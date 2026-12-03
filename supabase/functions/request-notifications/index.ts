// Internal worker. Cron authenticates with x-request-mail-secret, never a user JWT.
// Do not log envelopes, provider bodies, addresses, or credential values.
type Envelope = {
  id: string; claim_token: string; kind: 'support' | 'deletion';
  audience: 'operator' | 'customer'; event: string; request_id: string;
  to_email: string | null; reply_to: string; payload: Record<string, unknown>;
};
type Delivery = { delivered: boolean; providerId?: string; code?: string; retryable?: boolean };
type Attachment = { filename: string; content: string };
// Import problem photos (private support-attachments bucket) are attached as
// bytes, not links: the body stays identical across idempotent retries.
const ATTACHMENT_BUCKET = 'support-attachments';
const ATTACHMENT_PATH = /^[0-9a-f-]{36}\/[0-9a-f-]{36}\.jpg$/;
const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
const json = (status: number, value: Record<string, unknown>) =>
  new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
const safeEmail = (value: unknown): value is string => typeof value === 'string' &&
  value.length <= 254 && /^[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+$/.test(value);

// Hash both strings to fixed length, then compare every byte regardless of input.
async function authorized(given: string, expected: string): Promise<boolean> {
  const digest = async (s: string) => new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  const [a, b] = await Promise.all([digest(given), digest(expected)]);
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
  return difference === 0;
}

function dashboardProjectUrl(supabaseUrl: string): string | undefined {
  const match = /^https:\/\/([a-z0-9]{20})\.supabase\.co\/?$/.exec(supabaseUrl);
  if (match?.[0] === supabaseUrl) return `https://supabase.com/dashboard/project/${match[1]}`;
}

function message(job: Envelope, dashboard: string | undefined, attached = 0): { subject: string; text: string } {
  const operator = job.audience === 'operator';
  const reference = `申請編號：${job.request_id}`;
  const editor = dashboard ? `Table Editor\n${dashboard}/editor` : 'IShift 專案的 Table Editor';
  if (job.kind === 'support' && job.payload.category === 'import_problem') {
    const names = Array.isArray(job.payload.problem_names)
      ? job.payload.problem_names.filter((n): n is string => typeof n === 'string') : [];
    const stored = Array.isArray(job.payload.attachments) ? job.payload.attachments.length : 0;
    const skipped = stored - attached;
    const photos = stored === 0 ? '未附照片'
      : `${attached ? `${attached} 張（見附件）` : '無附件'}${skipped > 0 ? `；另有 ${skipped} 張無法附上（已被刪除或檔案過大），可在 Storage 的 support-attachments 查看` : ''}`;
    const modeLabels: Record<string, string> = {
      personal: '個人班表（無群組）', exact: '完全相同', ignore_trailing_numbers: '忽略名字後的數字',
      fuzzy_suggestions: '相似名字建議',
    };
    const mode = typeof job.payload.name_matching_mode === 'string'
      ? `${modeLabels[job.payload.name_matching_mode] ?? job.payload.name_matching_mode}（${job.payload.name_matching_mode}）`
      : '未提供';
    return {
      subject: operator ? 'IShift：新的匯入問題回報' : 'IShift：已收到您的問題回報',
      text: operator
        ? `${reference}\n使用者在「確認班表」畫面回報匯入問題。\n\n有問題的名字：${names.length ? names.join('、') : '未選擇'}\nApp 版本：${String(job.payload.app_version ?? '未提供')}\n群組名字比對模式：${mode}\n班表 ID：${String(job.payload.schedule_id ?? '未提供')}\n照片：${photos}\n\n開啟 ${editor}\n在 public.support_requests 用申請編號比對 id。可直接回覆此信聯絡已驗證的使用者。\n\n使用者描述（原文）：\n${String(job.payload.message ?? '')}`
        : `${reference}\n\n我們已收到您在匯入班表時回報的問題，開發者會查看您提供的照片和描述。您可以回覆此信補充資訊。\n\nIShift 客服\nappai@appai.info`,
    };
  }
  if (job.kind === 'support') return {
    subject: operator ? 'IShift：新的客服需求' : 'IShift：已收到您的客服需求',
    text: operator
      ? `${reference}\n已收到客服需求。\n\n開啟 ${editor}\n在 public.support_requests 用申請編號比對 id，查看案件內容。可直接回覆此信聯絡已驗證的使用者。若 Reply-To 為客服信箱，請先於後台查核聯絡方式。\n\n使用者內容（原文）：\n${String(job.payload.message ?? '')}`
      : `${reference}\n\n我們已收到您的客服需求，將由客服人員處理。您可以回覆此信補充資訊。\n\nIShift 客服\nappai@appai.info`,
  };
  const labels: Record<string, string> = {
    received: '已收到刪除帳號申請', pending: '等待處理', in_progress: '處理中',
    action_required: '需要您補充資訊', completed: '刪除流程已完成', rejected: '申請未完成',
  };
  const date = new Date(String(job.payload.due_at));
  if (!Number.isFinite(date.getTime()) || !labels[job.event]) throw new Error('invalid_envelope');
  const due = new Intl.DateTimeFormat('zh-TW', {
    timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date);
  const status = labels[job.event];
  const note = typeof job.payload.note === 'string' && job.payload.note.trim()
    ? `\n處理說明：\n${job.payload.note}\n` : '';
  const summary = `${reference}\n\n${status}。${note}\n本申請的處理目標為收到申請後 30 天內，目標日期為 ${due}（台灣時間）；此日期為處理目標。`;
  if (operator) {
    const lookup = `開啟 ${editor}\n在 public.account_deletion_requests 用申請編號比對 id，查看目前狀態。`;
    const active = job.event === 'received' || job.event === 'pending' || job.event === 'in_progress';
    const steps = active ? `

1. 目前狀態是 pending 或 in_progress 才繼續。若是 pending，先改為 in_progress。
2. 用該筆 user_id 在 Authentication → Users 核對帳號。${dashboard ? `\n${dashboard}/auth/users` : ''}
3. 先依內部刪除手冊盤點帳號資料、班表共享及群組依賴。在 Storage 的 shift-images、note-images 和 support-attachments 內，僅刪除以該 user_id 為名的資料夾中屬於本人的檔案。保留 bucket 和其他人的資料。${dashboard ? `\n${dashboard}/storage/buckets` : ''}
4. 處理完依賴與應刪資料後，再刪除 Auth 帳號。Auth 帳號移除後，仍須確認應刪資料和檔案均已清除，才把案件改為 completed。` : '';
    return { subject: `IShift：${status}`, text: `${summary}\n\n${lookup}${steps}` };
  }
  return {
    subject: `IShift：${status}`,
    text: `${summary}${job.event === 'completed' ? '\n客服已將此申請標記為完成。' : '\n若有需要補充的資訊或處理進度，我們會以電子郵件通知。'}\n\n您可直接回覆此信聯絡客服。\n\nIShift 客服\nappai@appai.info`,
  };
}

async function loadAttachments(job: Envelope, url: string, serviceKey: string): Promise<Attachment[] | Delivery> {
  if (job.audience !== 'operator' || !Array.isArray(job.payload.attachments)) return [];
  const files: Attachment[] = [];
  for (const [index, path] of job.payload.attachments.entries()) {
    if (typeof path !== 'string' || !ATTACHMENT_PATH.test(path)) return { delivered: false, code: 'invalid_envelope' };
    let response: Response;
    try {
      response = await fetch(`${url}/storage/v1/object/${ATTACHMENT_BUCKET}/${path}`, {
        signal: AbortSignal.timeout(10_000),
        headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
      });
    } catch {
      return { delivered: false, code: 'attachment_unavailable', retryable: true };
    }
    // A photo the user removed is skipped; the email still reports the case.
    if (response.status === 400 || response.status === 404) { await response.body?.cancel(); continue; }
    if (!response.ok) {
      await response.body?.cancel();
      return { delivered: false, code: 'attachment_unavailable', retryable: true };
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > MAX_ATTACHMENT_BYTES) continue;
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    files.push({ filename: `photo-${index + 1}.jpg`, content: btoa(binary) });
  }
  return files;
}

async function send(job: Envelope, key: string, from: string, dashboard: string | undefined,
  url: string, serviceKey: string): Promise<Delivery> {
  if (!job.to_email) return { delivered: false, code: 'no_verified_contact' };
  if (!safeEmail(job.to_email) || !safeEmail(job.reply_to)) {
    return { delivered: false, code: 'invalid_envelope' };
  }
  const attachments = await loadAttachments(job, url, serviceKey);
  if (!Array.isArray(attachments)) return attachments;
  let content: ReturnType<typeof message>;
  try { content = message(job, dashboard, attachments.length); }
  catch { return { delivered: false, code: 'invalid_envelope' }; }
  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST', signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json',
        'Idempotency-Key': job.id },
      body: JSON.stringify({ from, to: [job.to_email], reply_to: job.reply_to, ...content,
        ...(attachments.length ? { attachments } : {}) }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      const retryable = response.status === 429 || response.status >= 500;
      return { delivered: false, code: retryable ? 'provider_unavailable' : 'provider_rejected', retryable };
    }
    const result = await response.json();
    if (typeof result.id !== 'string' || result.id.length < 1 || result.id.length > 200) {
      return { delivered: false, code: 'provider_response', retryable: true };
    }
    return { delivered: true, providerId: result.id };
  } catch {
    // Acceptance may have happened: retry only with the same immutable key/body.
    return { delivered: false, code: 'provider_timeout', retryable: true };
  }
}

Deno.serve(async (request: Request) => {
  if (request.method !== 'POST') return json(405, { error: 'method_not_allowed' });
  const secret = Deno.env.get('REQUEST_MAIL_WORKER_SECRET');
  const key = Deno.env.get('RESEND_API_KEY');
  const from = Deno.env.get('REQUEST_MAIL_FROM');
  const url = Deno.env.get('SUPABASE_URL');
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!secret || !key || !from || !url || !serviceKey || /[\r\n]/.test(from)) {
    return json(503, { error: 'configuration_unavailable' });
  }
  const given = request.headers.get('x-request-mail-secret') ?? '';
  if (!await authorized(given, secret)) return json(401, { error: 'unauthorized' });
  const dashboard = dashboardProjectUrl(url);
  const rpc = async (name: string, body: Record<string, unknown>) => {
    const response = await fetch(`${url}/rest/v1/rpc/${name}`, {
      method: 'POST', signal: AbortSignal.timeout(10_000),
      headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`,
        'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    if (!response.ok) { await response.body?.cancel(); throw new Error('database_unavailable'); }
    return response.json();
  };
  try {
    const jobs: Envelope[] = await rpc('claim_request_notifications', { p_limit: 10 });
    let accepted = 0;
    for (const job of jobs) {
      const result = await send(job, key, from, dashboard, url, serviceKey);
      const recorded = await rpc('finish_request_notification', {
        p_id: job.id, p_claim_token: job.claim_token, p_delivered: result.delivered,
        p_provider_id: result.providerId ?? null, p_failure_code: result.code ?? null,
        p_retryable: result.retryable ?? false,
      });
      if (recorded && result.delivered) accepted++;
    }
    return json(200, { processed: jobs.length, accepted });
  } catch {
    // Unfinished claims recover after lease expiry, within the bounded retry window.
    return json(503, { error: 'delivery_unavailable' });
  }
});
