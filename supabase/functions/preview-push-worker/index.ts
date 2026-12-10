import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { createClient } from 'npm:@supabase/supabase-js@2';
import webpush from 'npm:web-push@3.6.7';

type Assignment = {
  assignment_id: string;
  student_id: string;
  student_name: string;
  teacher_id: string;
  title: string;
  penalty: string;
  deadline_date: string;
  deadline_time: string;
  revision_deadline_at: string | null;
  submitted_at: string | null;
  completed_at: string | null;
};
type State = {
  users: { id: string; role: 'teacher' | 'student' }[];
  assignments: Assignment[];
  subscriptions: { user_id: string; subscription: webpush.PushSubscription }[];
};

const url = Deno.env.get('SUPABASE_URL')!;
const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const publicKey = Deno.env.get('PUSH_VAPID_PUBLIC_KEY') || '';
const privateKey = Deno.env.get('PUSH_VAPID_PRIVATE_KEY') || '';
const subject = Deno.env.get('PUSH_VAPID_SUBJECT') || 'mailto:admin@daily-duty-reminder.app';
const supabase = createClient(url, serviceKey, { auth: { persistSession: false } });

if (publicKey && privateKey) webpush.setVapidDetails(subject, publicKey, privateKey);

function studentCopy(type: string, title: string, body: string) {
  if (type === 'deadline_24h') return {
    title: 'Đã mất dần kiên nhẫn!!!',
    body: 'Tin xấu! Nhà vua Thế Anh đang dần mất kiên nhẫn. Yêu cầu thường dân khẩn trương hoàn thiện nhiệm vụ trước khi quá muộn!',
  };
  if (type === 'deadline_1h') return {
    title: 'Nóng rồi đó 🔥',
    body: 'Nhà vua Thế Anh sắp điều quân xuống để truy tìm những kẻ chưa hoàn thành nhiệm vụ. Liệu hồn đấy!',
  };
  if (type === 'task_overdue') return {
    title: 'Ôi? Toang thật rồi!',
    body: 'Nhà vua Thế Anh đã tóm được kẻ chưa hoàn thành nhiệm vụ. Hiện đang tiến hành xét xử, chuẩn bị cho buổi gặp mặt kế tiếp!',
  };
  return { title, body };
}

function deadlineFor(row: Assignment): number {
  if (row.revision_deadline_at) return Date.parse(row.revision_deadline_at);
  return Date.parse(`${row.deadline_date}T${row.deadline_time}:00+07:00`);
}

Deno.serve(async (req: Request) => {
  if (req.method !== 'POST') return new Response('POST required', { status: 405 });
  const presentedSecret = req.headers.get('x-preview-push-secret') || '';
  if (!presentedSecret) return new Response('Unauthorized', { status: 401 });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(presentedSecret));
  const presentedHash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const { data: workerConfig, error: configError } = await supabase
    .from('preview_notification_config')
    .select('secret_hash')
    .eq('id', 'worker')
    .maybeSingle();
  if (configError) return Response.json({ error: configError.message }, { status: 500 });
  if (!workerConfig?.secret_hash || workerConfig.secret_hash !== presentedHash) {
    return new Response('Unauthorized', { status: 401 });
  }
  if (!publicKey || !privateKey) return Response.json({ error: 'VAPID secrets are not configured.' }, { status: 503 });

  const { data: stateRow, error: stateError } = await supabase
    .from('preview_notification_state')
    .select('payload')
    .eq('id', 'daily-duty-preview')
    .maybeSingle();
  if (stateError) return Response.json({ error: stateError.message }, { status: 500 });
  if (!stateRow?.payload) return Response.json({ ok: true, processed: 0, reason: 'No Preview state yet.' });

  const state = stateRow.payload as State;
  const roles = new Map((state.users || []).map((user) => [user.id, user.role]));
  const subscriptions = new Map<string, webpush.PushSubscription[]>();
  for (const row of state.subscriptions || []) {
    const list = subscriptions.get(row.user_id) || [];
    list.push(row.subscription);
    subscriptions.set(row.user_id, list);
  }

  const now = Date.now();
  const candidates: { userId: string; type: string; title: string; body: string; entityId: string }[] = [];
  for (const row of state.assignments || []) {
    if (row.completed_at || row.submitted_at) continue;
    const deadline = deadlineFor(row);
    if (!Number.isFinite(deadline)) continue;
    let type = '';
    if (now > deadline) type = 'task_overdue';
    else if (deadline - now <= 60 * 60 * 1000) type = 'deadline_1h';
    else if (deadline - now <= 24 * 60 * 60 * 1000) type = 'deadline_24h';
    if (!type) continue;

    const studentTitle = type === 'task_overdue' ? 'Nhiệm vụ đã quá hạn' : type === 'deadline_1h' ? 'Nóng rồi đó 🔥' : 'Đã mất dần kiên nhẫn!!!';
    const studentBody = type === 'task_overdue'
      ? `Nhiệm vụ “${row.title}” đã quá hạn. Hình phạt: ${row.penalty || 'Không có'}.`
      : type === 'deadline_1h'
        ? `Nhiệm vụ “${row.title}” còn 1 giờ nữa là đến hạn.`
        : `Nhiệm vụ “${row.title}” còn 24 giờ nữa là đến hạn.`;
    candidates.push({ userId: row.student_id, type, title: studentTitle, body: studentBody, entityId: row.assignment_id });
    if (type === 'task_overdue') {
      candidates.push({
        userId: row.teacher_id,
        type: 'student_overdue',
        title: 'Nhiệm vụ của học sinh đã quá hạn',
        body: `${row.student_name} chưa hoàn thành “${row.title}”.`,
        entityId: row.assignment_id,
      });
    }
  }

  let delivered = 0;
  let skipped = 0;
  for (const item of candidates) {
    const role = roles.get(item.userId);
    const targets = subscriptions.get(item.userId) || [];
    if (!role || !targets.length) { skipped += 1; continue; }
    const dedupeKey = `${item.userId}:${item.type}:${item.entityId}`;
    const { data: claim, error: claimError } = await supabase
      .from('preview_notification_deliveries')
      .upsert({
        dedupe_key: dedupeKey,
        user_id: item.userId,
        notification_type: item.type,
        entity_id: item.entityId,
        status: 'sent',
      }, { onConflict: 'dedupe_key', ignoreDuplicates: true })
      .select('dedupe_key');
    if (claimError) return Response.json({ error: claimError.message }, { status: 500 });
    if (!claim?.length) { skipped += 1; continue; }

    const copy = role === 'student' ? studentCopy(item.type, item.title, item.body) : { title: item.title, body: item.body };
    let success = 0;
    let expired = 0;
    for (const subscription of targets) {
      try {
        await webpush.sendNotification(subscription, JSON.stringify({
          title: copy.title,
          body: copy.body,
          url: role === 'teacher' ? '/teacher/notifications' : '/student/notifications',
          tag: `ddr-${item.type}-${item.entityId}`,
        }));
        success += 1;
      } catch (error) {
        const status = (error as { statusCode?: number }).statusCode;
        if (status === 404 || status === 410) expired += 1;
        else console.error('Preview push delivery error:', status || error);
      }
    }
    if (success > 0) delivered += 1;
    else if (expired === targets.length) {
      await supabase.from('preview_notification_deliveries').update({ status: 'expired' }).eq('dedupe_key', dedupeKey);
    } else {
      // No endpoint accepted the push; remove the claim so the next cron run retries.
      await supabase.from('preview_notification_deliveries').delete().eq('dedupe_key', dedupeKey);
    }
  }

  return Response.json({ ok: true, candidates: candidates.length, delivered, skipped });
});
