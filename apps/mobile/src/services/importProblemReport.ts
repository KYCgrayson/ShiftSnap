import { Image, Platform } from 'react-native';
import Constants from 'expo-constants';
import * as ImageManipulator from 'expo-image-manipulator';
import { Directory, File, Paths } from 'expo-file-system';
import { supabase } from './supabase';

// Private bucket: only the uploader and the server (operator email) can read.
const BUCKET = 'support-attachments';
// Roster text must stay legible for the developer, but stay well under the
// 5 MB bucket limit and keep the operator email small.
const MAX_DIMENSION = 2400;
const JPEG_QUALITY = 0.8;

const isLocalFile = (uri: string): boolean => /^(file|content):\/\//i.test(uri);

function newId(): string {
  const c = globalThis.crypto as { randomUUID?: () => string } | undefined;
  if (c?.randomUUID) return c.randomUUID();
  // RFC 4122 v4 shape; the server only accepts this path format.
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
    const r = (Math.random() * 16) | 0;
    return (ch === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

function getSize(uri: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    Image.getSize(uri, (width, height) => resolve({ width, height }), reject);
  });
}

async function toLocalFile(uri: string): Promise<string> {
  if (isLocalFile(uri)) return uri;
  // Reopened schedules use a signed HTTPS URL to the private roster photo.
  const file = await File.downloadFileAsync(uri, new Directory(Paths.cache), { idempotent: true });
  return file.uri;
}

async function compress(uri: string): Promise<string> {
  const local = await toLocalFile(uri);
  const { width, height } = await getSize(local);
  const longest = Math.max(width, height);
  const actions = longest > MAX_DIMENSION
    ? [{ resize: width >= height ? { width: MAX_DIMENSION } : { height: MAX_DIMENSION } }]
    : [];
  const result = await ImageManipulator.manipulateAsync(local, actions, {
    compress: JPEG_QUALITY,
    format: ImageManipulator.SaveFormat.JPEG,
  });
  return result.uri;
}

async function uploadAttachment(userId: string, uri: string): Promise<string> {
  const compressed = await compress(uri);
  const blob = await (await fetch(compressed)).blob();
  const path = `${userId}/${newId()}.jpg`;
  const { error } = await supabase.storage
    .from(BUCKET)
    .upload(path, blob, { contentType: 'image/jpeg', upsert: false });
  if (error) throw error;
  return path;
}

export function appVersionLabel(): string {
  const version = Constants.expoConfig?.version ?? 'unknown';
  return `${version} (${Platform.OS})`.replace(/[^0-9A-Za-z.+() _-]/g, '').slice(0, 40);
}

// Mirrors the RPC limits (≤50 names, each ≤100 chars) so one long name
// cannot fail the whole report.
export function cleanProblemNames(names: string[]): string[] {
  const cleaned = names.map((n) => Array.from(n.trim()).slice(0, 100).join('')).filter(Boolean);
  return [...new Set(cleaned)].slice(0, 50);
}

export interface ImportProblemReport {
  userId: string;
  description: string;
  scheduleId?: string | null;
  problemNames: string[];
  photoUris: string[];
}

/** Uploads photos, then files the report. Returns the receipt id. */
export async function submitImportProblemReport(report: ImportProblemReport): Promise<string> {
  const uploaded: string[] = [];
  try {
    for (const uri of report.photoUris.slice(0, 2)) {
      uploaded.push(await uploadAttachment(report.userId, uri));
    }
  } catch (e) {
    // Best effort: do not leave unreferenced photos behind. Once the report
    // RPC has been sent, photos stay: a lost response may hide a saved report.
    if (uploaded.length) await supabase.storage.from(BUCKET).remove(uploaded).then(() => undefined, () => undefined);
    throw e;
  }
  const { data, error } = await supabase.rpc('submit_import_problem_report', {
    p_message: report.description.trim(),
    p_schedule_id: report.scheduleId || null,
    p_problem_names: cleanProblemNames(report.problemNames),
    p_app_version: appVersionLabel(),
    p_attachment_paths: uploaded,
  });
  if (error || typeof data !== 'string') {
    // The server answered with a rejection (e.g. rate limit), so no report
    // references these photos. A network failure without a server error code
    // may hide a saved report, so those photos are kept.
    if (error?.code && uploaded.length) {
      await supabase.storage.from(BUCKET).remove(uploaded).then(() => undefined, () => undefined);
    }
    throw new Error('unconfirmed');
  }
  return data;
}
