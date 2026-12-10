import { randomUUID } from 'node:crypto';
import { HttpError } from './errors.ts';

const bucket = process.env.SUPABASE_STORAGE_BUCKET || 'task-files';
const databaseSnapshotBucket = process.env.SUPABASE_DATABASE_BUCKET || 'app-database-backups';
const maxBytes = 10 * 1024 * 1024;

function assertTaskStorageBucket() {
  if (bucket === databaseSnapshotBucket) {
    throw new Error('Refusing to run task-file cleanup against the database backup bucket.');
  }
}

function isManagedPath(path: string, prefix: 'materials' | 'submissions') {
  const parts = path.split('/');
  return parts[0] === prefix &&
    parts.length >= 2 &&
    parts.slice(1).every((part) => Boolean(part) && part !== '.' && part !== '..' && !part.includes(String.fromCharCode(92)));
}

type StoredFile = {
  id: string;
  task_id?: string;
  assignment_id?: string;
  student_id?: string;
  teacher_id?: string;
  file_name: string;
  display_name?: string | null;
  storage_path: string | null;
  mime_type: string | null;
  size_bytes: number;
  link_url: string | null;
  comment?: string;
  created_at: string;
  signedUrl?: string | null;
};

function config() {
  const url = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
  const legacyKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  const secretKey = process.env.SUPABASE_SECRET_KEY || '';
  const key = secretKey || legacyKey;
  if (!url || !key) throw new HttpError(503, 'Supabase is not connected yet. Add SUPABASE_URL and SUPABASE_SECRET_KEY in Render.');
  return { url, key, legacy: !secretKey && Boolean(legacyKey) };
}

async function request(path: string, init: RequestInit = {}) {
  const { url, key, legacy } = config();
  const response = await fetch(`${url}${path}`, {
    ...init,
    headers: {
      apikey: key,
      ...(legacy ? { Authorization: `Bearer ${key}` } : {}),
      ...(init.headers || {}),
    },
  });
  const raw = await response.text();
  let data: any = null;
  try { data = raw ? JSON.parse(raw) : null; } catch { data = raw; }
  if (!response.ok) {
    console.error('Supabase request failed:', response.status, data);
    throw new HttpError(502, 'Cloud storage could not complete the request. Check the Supabase setup.');
  }
  return data;
}

const databaseSnapshotPath = '_system/duty.sqlite.gz';

function storageAuthHeaders(key: string, legacy: boolean): Record<string, string> {
  return {
    apikey: key,
    ...(legacy ? { Authorization: `Bearer ${key}` } : {}),
  };
}

/** Download the last durable SQLite snapshot before the app opens its local database. */
export async function downloadDatabaseSnapshot(): Promise<Buffer | null> {
  const { url, key, legacy } = config();
  const objectPath = databaseSnapshotPath.split('/').map(encodeURIComponent).join('/');
  const response = await fetch(`${url}/storage/v1/object/${databaseSnapshotBucket}/${objectPath}`, {
    headers: storageAuthHeaders(key, legacy),
  });
  if (!response.ok) {
    const detail = await response.text();
    if (response.status === 404 || (response.status === 400 && /object not found|not_found|404/i.test(detail))) return null;
    console.error('Database snapshot download failed:', response.status, detail.slice(0, 500));
    throw new Error('Could not restore the application database from cloud storage.');
  }
  return Buffer.from(await response.arrayBuffer());
}

/** Save a compressed, consistent SQLite snapshot to private Supabase Storage. */
export async function uploadDatabaseSnapshot(snapshot: Buffer): Promise<void> {
  const { url, key, legacy } = config();
  const objectPath = databaseSnapshotPath.split('/').map(encodeURIComponent).join('/');
  const response = await fetch(`${url}/storage/v1/object/${databaseSnapshotBucket}/${objectPath}`, {
    method: 'POST',
    headers: {
      ...storageAuthHeaders(key, legacy),
      'Content-Type': 'application/gzip',
      'x-upsert': 'true',
      'Cache-Control': 'no-store',
    },
    body: snapshot as unknown as BodyInit,
  });
  if (!response.ok) {
    const detail = await response.text();
    console.error('Database snapshot upload failed:', response.status, detail.slice(0, 500));
    throw new Error('Could not save the application database to cloud storage.');
  }
}

/** One-time import of the existing core tables when no cloud snapshot exists yet. */
export async function loadLegacyDatabaseRows(): Promise<Record<string, Record<string, unknown>[]>> {
  const tables = [
    'users',
    'classes',
    'class_members',
    'tasks',
    'task_assignments',
    'task_completions',
    'notifications',
  ];
  const entries = await Promise.all(tables.map(async (table) => {
    const rows: Record<string, unknown>[] = [];
    const pageSize = 1000;
    for (let offset = 0; ; offset += pageSize) {
      const result = await request(`/rest/v1/${table}?select=*`, {
        method: 'GET',
        headers: {
          'Range-Unit': 'items',
          Range: `${offset}-${offset + pageSize - 1}`,
        },
      });
      const page = Array.isArray(result) ? result as Record<string, unknown>[] : [];
      rows.push(...page);
      if (page.length < pageSize) break;
    }
    return [table, rows] as const;
  }));
  return Object.fromEntries(entries);
}

/** Mirror only the minimal Preview push/deadline state; never writes to app tables or the SQLite backup bucket. */
export async function syncPreviewNotificationState(payload: Record<string, unknown>): Promise<void> {
  await request('/rest/v1/preview_notification_state?on_conflict=id', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=minimal',
    },
    body: JSON.stringify({
      id: 'daily-duty-preview',
      payload,
      updated_at: new Date().toISOString(),
    }),
  });
}

function safeName(name: string) {
  return name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-120) || 'upload';
}

function storedPaths(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed.filter((item) => typeof item === 'string');
  } catch {}
  return [value];
}

function storedNames(value: string): string[] {
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed.map(String);
  } catch {}
  return [value];
}

function decodeFile(body: Record<string, unknown>) {
  const name = String(body.fileName || '').trim();
  const mime = String(body.mimeType || '').toLowerCase();
  const encoded = String(body.base64 || '');
  if (!name || !encoded) throw new HttpError(400, 'Choose a file to upload.');
  const allowed = new Set([
    'application/pdf',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'image/jpeg',
    'image/png',
    'image/webp',
  ]);
  if (!allowed.has(mime)) throw new HttpError(400, 'Supported files: PDF, DOC, DOCX, JPG, PNG and WEBP.');
  const base64 = encoded.replace(/^data:[^;]+;base64,/, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) throw new HttpError(400, 'Invalid file data.');
  const buffer = Buffer.from(base64, 'base64');
  if (!buffer.length || buffer.length > maxBytes) throw new HttpError(413, 'Each file must be 10 MB or smaller.');
  return { name: safeName(name), mime, buffer };
}

async function uploadFile(body: Record<string, unknown>, folder: string) {
  config();
  const file = decodeFile(body);
  const path = `${folder}/${randomUUID()}-${file.name}`;
  await request(`/storage/v1/object/${bucket}/${path.split('/').map(encodeURIComponent).join('/')}`, {
    method: 'POST',
    headers: { 'Content-Type': file.mime, 'x-upsert': 'false' },
    body: file.buffer as unknown as BodyInit,
  });
  return { path, name: file.name, mime: file.mime, size: file.buffer.length };
}

async function uploadMany(files: Record<string, unknown>[], folder: string) {
  if (!files.length) return [];
  const decoded = files.map(decodeFile);
  const total = decoded.reduce((sum, item) => sum + item.buffer.length, 0);
  if (total > maxBytes) throw new HttpError(413, 'All files together must be 10 MB or smaller.');
  const uploaded: { path: string; name: string; mime: string; size: number }[] = [];
  try {
    for (const file of decoded) {
      const path = `${folder}/${randomUUID()}-${file.name}`;
      await request(`/storage/v1/object/${bucket}/${path.split('/').map(encodeURIComponent).join('/')}`, {
        method: 'POST',
        headers: { 'Content-Type': file.mime, 'x-upsert': 'false' },
        body: file.buffer as unknown as BodyInit,
      });
      uploaded.push({ path, name: file.name, mime: file.mime, size: file.buffer.length });
    }
    return uploaded;
  } catch (error) {
    await Promise.all(uploaded.map((item) => request(`/storage/v1/object/${bucket}/${item.path.split('/').map(encodeURIComponent).join('/')}`, { method: 'DELETE' }).catch(() => null)));
    throw error;
  }
}

async function signedUrl(path: string | null) {
  if (!path) return null;
  const result = await request(`/storage/v1/object/sign/${bucket}/${path.split('/').map(encodeURIComponent).join('/')}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ expiresIn: 3600 }),
  });
  const value = result?.signedURL || result?.signedUrl;
  if (!value) return null;
  const { url } = config();
  return String(value).startsWith('http') ? value : `${url}/storage/v1${String(value).startsWith('/') ? '' : '/'}${value}`;
}

async function rows(table: string, query: string) {
  return await request(`/rest/v1/${table}?${query}`, { method: 'GET' }) as StoredFile[];
}

async function insert(table: string, values: Record<string, unknown>) {
  const result = await request(`/rest/v1/${table}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
    body: JSON.stringify(values),
  });
  return Array.isArray(result) ? result[0] : result;
}

export async function listMaterials(taskId: string) {
  const items = await rows('task_materials', `task_id=eq.${encodeURIComponent(taskId)}&select=*&order=created_at.asc`);
  return await Promise.all(items.map(async (item) => ({ ...item, signedUrl: await signedUrl(item.storage_path) })));
}

export async function createMaterial(taskId: string, teacherId: string, body: Record<string, unknown>) {
  const link = String(body.linkUrl || '').trim();
  let file: { path: string; name: string; mime: string; size: number } | null = null;
  if (body.base64) file = await uploadFile(body, `materials/${taskId}`);
  if (!file && !/^https?:\/\//i.test(link)) throw new HttpError(400, 'Add a file or a valid https:// link.');
  return await insert('task_materials', {
    task_id: taskId,
    teacher_id: teacherId,
    file_name: file?.name || String(body.label || 'Reference link').slice(0, 160),
    display_name: String(body.displayName || body.label || file?.name || 'Tài liệu tham khảo').trim().slice(0, 160),
    storage_path: file?.path || null,
    mime_type: file?.mime || null,
    size_bytes: file?.size || 0,
    link_url: file ? null : link,
  });
}

export async function createSubmission(assignmentId: string, studentId: string, body: Record<string, unknown>, expiresAt: string) {
  const link = String(body.linkUrl || '').trim();
  const suppliedFiles = Array.isArray(body.files) ? body.files as Record<string, unknown>[] : [];
  const files = suppliedFiles.length ? await uploadMany(suppliedFiles, `submissions/${assignmentId}`) :
    body.base64 ? [await uploadFile(body, `submissions/${assignmentId}`)] : [];
  if (!files.length && !/^https?:\/\//i.test(link)) throw new HttpError(400, 'Submit one or more files or a valid https:// link.');
  const total = files.reduce((sum, item) => sum + item.size, 0);
  if (total > maxBytes) throw new HttpError(413, 'All files together must be 10 MB or smaller.');
  return await insert('assignment_submissions', {
    assignment_id: assignmentId,
    student_id: studentId,
    file_name: files.length ? JSON.stringify(files.map((item) => item.name)) : String(body.label || 'Submitted link').slice(0, 160),
    display_name: String(body.displayName || (files.length ? 'Bài nộp' : 'Đường dẫn bài nộp')).trim().slice(0, 160),
    storage_path: files.length ? JSON.stringify(files.map((item) => item.path)) : null,
    mime_type: files.length ? JSON.stringify(files.map((item) => item.mime)) : null,
    size_bytes: total,
    link_url: files.length ? null : link,
    comment: String(body.comment || '').slice(0, 1000),
    expires_at: expiresAt,
  });
}

export async function listSubmissions(assignmentId: string, studentId?: string) {
  const filter = studentId ? `&student_id=eq.${encodeURIComponent(studentId)}` : '';
  const items = await rows('assignment_submissions', `assignment_id=eq.${encodeURIComponent(assignmentId)}&select=*&order=created_at.desc${filter}`);
  return await Promise.all(items.map(async (item) => {
    const reviews = await rows('assignment_reviews', `submission_id=eq.${encodeURIComponent(item.id)}&select=*&order=created_at.desc&limit=1`);
    const paths = storedPaths(item.storage_path);
    const names = storedNames(item.file_name);
    const files = await Promise.all(paths.map(async (path, index) => ({
      file_name: names[index] || item.file_name,
      signedUrl: await signedUrl(path),
    })));
    const primaryUrl = files[0]?.signedUrl || null;
    return { ...item, files, signedUrl: primaryUrl, review: reviews[0] || null };
  }));
}

export async function getSubmission(submissionId: string): Promise<StoredFile & { assignment_id: string; student_id: string }> {
  const items = await rows('assignment_submissions', `id=eq.${encodeURIComponent(submissionId)}&select=*&limit=1`);
  if (!items[0]) throw new HttpError(404, 'Submission not found.');
  return items[0];
}

export async function reviewSubmission(submissionId: string, teacherId: string, status: 'approved' | 'revision_requested', feedback: string) {
  const submission = await getSubmission(submissionId);
  const result = await insert('assignment_reviews', {
    submission_id: submissionId,
    teacher_id: teacherId,
    status,
    feedback: feedback.slice(0, 2000),
  });
  return { submission, review: result };
}


export async function cleanupExpiredSubmissions() {
  assertTaskStorageBucket();
  const expired = await rows('assignment_submissions', `expires_at=lte.${encodeURIComponent(new Date().toISOString())}&select=id,storage_path`);
  let removed = 0;
  for (const item of expired) {
    const paths = storedPaths(item.storage_path);
    // Never allow a malformed database path to point cleanup outside the submissions folder.
    if (paths.some((path) => !isManagedPath(path, 'submissions'))) {
      console.error('Skipping expired submission with an unexpected storage path:', item.id);
      continue;
    }
    // Keep the database row if any file deletion fails so the next sweep can retry safely.
    for (const path of paths) {
      await request(`/storage/v1/object/${bucket}/${path.split('/').map(encodeURIComponent).join('/')}`, { method: 'DELETE' });
    }
    await request(`/rest/v1/assignment_submissions?id=eq.${encodeURIComponent(item.id)}`, { method: 'DELETE' });
    removed += 1;
  }
  return removed;
}

/** Remove a task's material records and their files. The separate backup bucket is never touched. */
export async function deleteTaskMaterials(taskId: string): Promise<number> {
  assertTaskStorageBucket();
  const items = await rows('task_materials', `task_id=eq.${encodeURIComponent(taskId)}&select=id,storage_path`);
  // Remove references first. If Storage is temporarily unavailable, the orphan sweep can retry later.
  await request(`/rest/v1/task_materials?task_id=eq.${encodeURIComponent(taskId)}`, { method: 'DELETE' });
  for (const item of items) {
    for (const path of storedPaths(item.storage_path)) {
      if (!isManagedPath(path, 'materials')) {
        console.error('Skipping task material with an unexpected storage path:', item.id);
        continue;
      }
      try {
        await request(`/storage/v1/object/${bucket}/${path.split('/').map(encodeURIComponent).join('/')}`, { method: 'DELETE' });
      } catch (error) {
        console.error('Task material file cleanup failed; orphan sweep will retry:', path, error);
      }
    }
  }
  return items.length;
}

type StorageListEntry = {
  name: string;
  id?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
};

/** Recursively list objects under an app-owned folder in task-files. */
async function listStorageFiles(prefix: 'materials' | 'submissions') {
  const pending = [`${prefix}/`];
  const visited = new Set<string>();
  const files: { path: string; createdAt: string | null }[] = [];

  while (pending.length) {
    const current = pending.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);

    for (let offset = 0; ; offset += 100) {
      const page = await request(`/storage/v1/object/list/${bucket}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prefix: current,
          limit: 100,
          offset,
          sortBy: { column: 'name', order: 'asc' },
        }),
      }) as StorageListEntry[];

      if (!Array.isArray(page) || page.length === 0) break;
      for (const entry of page) {
        if (!entry?.name || entry.name === '.' || entry.name === '..') continue;
        const path = `${current}${entry.name}`;
        if (entry.id == null) {
          const folderPath = `${path}/`;
          if (!visited.has(folderPath)) pending.push(folderPath);
        } else {
          files.push({ path, createdAt: entry.created_at || entry.updated_at || null });
        }
      }
      if (page.length < 100) break;
    }
  }

  return files;
}

async function referencedStoragePaths(table: 'task_materials' | 'assignment_submissions') {
  const referenced = new Set<string>();
  for (let offset = 0; ; offset += 1000) {
    const page = await request(`/rest/v1/${table}?select=storage_path`, {
      method: 'GET',
      headers: {
        'Range-Unit': 'items',
        Range: `${offset}-${offset + 999}`,
      },
    }) as { storage_path: string | null }[];
    if (!Array.isArray(page)) break;
    for (const row of page) {
      for (const path of storedPaths(row.storage_path)) referenced.add(path);
    }
    if (page.length < 1000) break;
  }
  return referenced;
}

/**
 * Delete only unreferenced app uploads older than seven days.
 * A grace period protects files between upload and database-record creation.
 * This scans task-files/materials and task-files/submissions only; it never lists or deletes backups.
 */
export async function cleanupOrphanedStorageObjects(activeTaskIds: string[]): Promise<number> {
  assertTaskStorageBucket();
  const activeTasks = new Set(activeTaskIds);

  // A task may have been deleted while Supabase was unavailable. Collect all
  // material rows before deleting any so offset pagination cannot skip records.
  const allMaterials: { id: string; task_id: string; storage_path: string | null }[] = [];
  for (let offset = 0; ; offset += 1000) {
    const page = await request('/rest/v1/task_materials?select=id,task_id,storage_path', {
      method: 'GET',
      headers: { 'Range-Unit': 'items', Range: `${offset}-${offset + 999}` },
    }) as { id: string; task_id: string; storage_path: string | null }[];
    if (!Array.isArray(page) || page.length === 0) break;
    allMaterials.push(...page);
    if (page.length < 1000) break;
  }
  for (const material of allMaterials) {
    if (activeTasks.has(material.task_id)) continue;
    await request(`/rest/v1/task_materials?id=eq.${encodeURIComponent(material.id)}`, { method: 'DELETE' });
    for (const path of storedPaths(material.storage_path)) {
      if (!isManagedPath(path, 'materials')) continue;
      try {
        await request(`/storage/v1/object/${bucket}/${path.split('/').map(encodeURIComponent).join('/')}`, { method: 'DELETE' });
      } catch (error) {
        console.error('Deleted-task material cleanup failed; orphan sweep will retry:', path, error);
      }
    }
  }

  const [materialPaths, submissionPaths] = await Promise.all([
    referencedStoragePaths('task_materials'),
    referencedStoragePaths('assignment_submissions'),
  ]);
  const referenced = new Set([...materialPaths, ...submissionPaths]);
  const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
  let removed = 0;

  for (const prefix of ['materials', 'submissions'] as const) {
    const files = await listStorageFiles(prefix);
    for (const file of files) {
      if (referenced.has(file.path)) continue;
      const createdAt = file.createdAt ? Date.parse(file.createdAt) : NaN;
      // If Storage doesn't provide a trustworthy timestamp, leave the object untouched.
      if (!Number.isFinite(createdAt) || createdAt > cutoff) continue;
      try {
        await request(`/storage/v1/object/${bucket}/${file.path.split('/').map(encodeURIComponent).join('/')}`, { method: 'DELETE' });
        removed += 1;
      } catch (error) {
        console.error('Orphan storage cleanup failed; will retry next run:', file.path, error);
      }
    }
  }
  return removed;
}
