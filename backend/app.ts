import {
  AI_DAILY_LIMIT,
  AI_EDIT_SCHEMA,
  AI_SCHEMA,
  aiEditSystem,
  aiSelfCheck,
  aiSystem,
  cleanAiEdit,
  cleanAiWorkout,
  type AiBase,
  type AiCall,
  type AiContent,
} from './aiWorkout';
import { catalog } from '../src/catalog';
import { groupMuscles, exerciseRules, programIssue } from '../src/trainingRules';
import { cleanFocus, cleanMuscles, cleanTargets, type Focus } from '../src/volume';
import { cleanRestrictions, cleanSwaps, withSwap, type Swap } from '../src/restrictions';
import { cleanPhases, type PhasePlan } from '../src/phases';
import { clientInsights, sessionRecords, type ClientInsights } from '../src/analytics';
import { nowIso } from '../src/clock';
import type { AutoFinished, OpenWorkout } from '../src/types';
import { doneDiffers, fitPlan, mergeEntries, mergeText } from '../src/draftMerge';
import { mergeProgramDays, type SwapEntry } from '../src/programMerge';

// The request logic is written against this small surface so the same code runs
// on Supabase (backend/server.ts) and in the demo build (in-browser database).
export interface Db {
  list<T>(
    table: string,
    opts?: { limit?: number; nextToken?: string },
  ): Promise<{ items: Array<T & { id: string }>; nextToken?: string | null }>;
  get<T>(table: string, ids: string[]): Promise<Array<T | null | undefined>>;
  /** `ids`: the new rows' ids when known in advance (otherwise made up). */
  add<T>(table: string, records: T[], ids?: string[]): Promise<Array<string | null | undefined>>;
  update<T>(table: string, rows: Array<{ id: string; record: T }>): Promise<boolean[]>;
  remove(table: string, ids: string[]): Promise<void>;
  /**
   * Writes the one row of a one-row table only if nobody wrote it meanwhile: the row `rowId` still has revision
   * `expected` (`rowId` null: there is no row yet). False when another request was first.
   */
  swap<T>(table: string, rowId: string | null, record: T, expected: string | null): Promise<boolean>;
}
export interface Ctx {
  user?: { userId: string; name?: string; email?: string } | null;
  body: any;
  params: Record<string, string>;
  query: Record<string, string | undefined>;
}
/** Creating sign-in accounts: only the server has the rights (the demo fakes it). */
export interface Accounts {
  /** A confirmed email + password account, so nobody waits for an email. */
  createUser(email: string, password: string): Promise<{ userId?: string; exists?: boolean }>;
  /** Owner only, for empty accounts: find an account by email and set its password (confirmed). */
  findUser(email: string): Promise<string | null>;
  setPassword(userId: string, password: string): Promise<void>;
}
/**
 * SHA-256 of the app owner's email (the address itself stays out of the code). The owner may give a password
 * to an existing but empty account, e.g. one made by mistake, since the built-in mail can't be relied on.
 */
const OWNER_EMAIL_HASHES = ['f459ed264a6d68118d4c01417c7fbb8c65c8671eb9765143cd341127c31100b0'];
async function isOwner(email?: string) {
  if (!email || typeof crypto === 'undefined' || !crypto.subtle) return false;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(email.trim().toLowerCase()));
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  return OWNER_EMAIL_HASHES.includes(hex);
}
export interface Sdk {
  db: Db;
  accounts?: Accounts;
  error: (message: string, status?: number) => any;
  json: (data: unknown, status?: number) => any;
  requireAuth: () => any;
  router: (routes: Record<string, any[]>) => any;
  /** The language model for «Разобрать нейросетью» (backend/aiWorkout.ts); absent — not connected (no key, the demo). */
  ai?: AiCall;
}

type Role = 'trainer' | 'client';

interface Profile {
  role: Role;
  name: string;
  email: string;
  /** Trainer: own picture (src/ui/avatars.tsx). */
  avatar?: string;
}
export interface ClientNotes {
  goal?: string;
  limits?: string;
  notes?: string;
  /** Ticked restrictions (src/restrictions.ts): exercises that do not suit are not picked by the app. */
  restrictions?: string[];
}
interface ClientRecord {
  clientId: string;
  clientName: string;
  clientEmail: string;
  /** Account linked to this client; absent for clients without the app. Legacy records use clientId as the account id. */
  userId?: string | null;
  connectedAt: string;
  createdAt?: string;
  checkedInAt?: string | null;
  visits?: string[];
  latestSessionId?: string;
  latestCompletedAt?: string;
  needsReview?: boolean;
  notes?: ClientNotes;
  insights?: ClientInsights;
  archived?: boolean;
  /** Ready-made picture chosen by the trainer. */
  avatar?: string;
  /** Specialisation plan: stages of accents one after another (src/phases.ts). */
  phases?: PhasePlan;
  /** Replacements made «насовсем» in the gym (src/restrictions.ts): what the app picks has the chosen exercise instead. */
  swaps?: Swap[];
}
interface CoachRecord {
  trainerId: string;
  trainerName: string;
  connectedAt: string;
  /** The trainer's client key for this account; legacy records omit it (key = account id). */
  clientId?: string;
}
interface Exercise {
  id: string;
  name: string;
  muscleGroup: string;
  equipment: string;
  muscles?: string[];
  custom?: boolean;
}
interface ProgramExercise {
  muscles?: string[];
  exerciseId: string;
  exerciseName: string;
  sets: number;
  repMin: number;
  repMax: number;
  targetRir: number;
}
interface ProgramDay {
  id: string;
  name: string;
  exercises: ProgramExercise[];
}
interface ProgramRecord {
  nextDayId?: string;
  lastCompletedAt?: string;
  lastRecordedByRole?: Role;
  trainerId: string;
  trainerName: string;
  clientId: string;
  clientName: string;
  name: string;
  days: ProgramDay[];
  createdAt: string;
  updatedAt?: string;
  archived?: boolean;
  /** Workouts a week (1–7) when not every workout of the program is done each week: the plan of the weekly volume. */
  perWeek?: number;
  /** Weekly sets per muscle part the trainer aims at (the program made «По объёму»). */
  targets?: Record<string, number>;
  /** The client's experience and the accents (specialisation) the targets were made from. */
  focus?: Focus;
  /** Hidden per-client program for workouts made up in the gym ("Свободная тренировка"). */
  free?: boolean;
  /** Free program only: exercises of the last free workout, to start the next one "как в прошлый раз". */
  lastFree?: FreeExercise[];
  /** Replacements «насовсем» from the gym, latest last: an editor opened before them knows which exercise took whose place. */
  swapLog?: Array<SwapEntry & { at: string }>;
}
interface FreeExercise extends ExtraPlan {
  exerciseId: string;
  exerciseName: string;
  sets: number;
}
interface AssignmentRecord {
  trainerId: string;
  trainerName: string;
  programId: string;
  programName: string;
  assignedAt: string;
}
interface InviteRecord {
  trainerId: string;
  trainerName: string;
  clientName: string;
  clientId?: string;
  createdAt: string;
  usedBy: string | null;
}
interface SetEntry {
  weight: number;
  reps: number;
  rir: number | null;
}
interface SessionExercise {
  exerciseId: string;
  exerciseName: string;
  /** Planned exercise this one stands in for during a single workout (the program is unchanged). */
  replaces?: string;
  /** Left out of this workout only; done sets still count. */
  skipped?: boolean;
  /** Added in the gym for this workout only, with its own targets (sets = sets.length). */
  extra?: ExtraPlan;
  /** Short comment on this exercise in this workout, e.g. "seat at 4, knee ok". */
  note?: string;
  /** Own exercise: its muscles at the time, so volume and history do not depend on the program staying. */
  muscles?: string[];
  sets: SetEntry[];
}
interface ExtraPlan {
  repMin: number;
  repMax: number;
  targetRir: number;
  /** Came over from another workout opened by mistake: for this workout only, never joins the program. */
  once?: boolean;
  /** Took over the remaining sets of this planned exercise of the day (swapped mid-exercise; done sets stay there). */
  instead?: string;
}
interface SessionRecord {
  recordedByRole?: Role;
  recordedByName?: string;
  /** Recorded by the server: left open, nothing saved for STALE_DRAFT_MS. */
  autoFinished?: boolean;
  feedback?: string;
  trainerId: string;
  programId: string;
  programName: string;
  dayId: string;
  dayName: string;
  completedAt: string;
  exercises: SessionExercise[];
  /** Comments on exercises left without a done set («плечо болит, не делал»): kept with the workout. */
  skippedNotes?: SkippedNote[];
}
interface SkippedNote {
  exerciseId: string;
  exerciseName: string;
  note: string;
}
interface DraftRecord {
  revision?: string;
  closed?: boolean;
  feedback?: string;
  updatedByRole?: Role;
  exercises: SessionExercise[];
  updatedAt: string;
  /** A finished workout: its record, and when it was finished (entries from the other phone may still come in). */
  sessionId?: string;
  closedAt?: string;
  /** The device's date at the last save: the visit's day when the workout is recorded by the server. */
  localDate?: string;
  /** Finished by the server after a long pause (see finishStale). */
  autoClosed?: boolean;
  /**
   * The program's version (its updatedAt) this draft was rewritten for, after a change from the journal: the journal
   * does not fit it to the program again (a swap mid-exercise keeps its set counts).
   */
  programAt?: string;
}

const tableKey = (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, '_');
const profileTable = (userId: string) => 'profile:' + tableKey(userId);
const clientsTable = (trainerId: string) => 'clients:' + tableKey(trainerId);
const coachesTable = (userId: string) => 'coaches:' + tableKey(userId);
const programsTable = (trainerId: string) => 'programs:' + tableKey(trainerId);
const assignmentsTable = (clientId: string) => 'assignments:' + tableKey(clientId);
const sessionsTable = (clientId: string) => 'sessions:' + tableKey(clientId);
const customExercisesTable = (trainerId: string) => 'custom_exercises:' + tableKey(trainerId);
/** One row: the drawing the trainer picked for an exercise (exercise id → id of the catalog exercise drawn). */
const exerciseArtTable = (trainerId: string) => 'exercise_art:' + tableKey(trainerId);
const inviteTable = (code: string) => 'invite:' + tableKey(code);
const lastResultTable = (clientId: string, exerciseId: string) =>
  'last:' + tableKey(clientId) + ':' + tableKey(exerciseId);
const draftTable = (clientId: string, programId: string, dayId: string) =>
  'draft:' + tableKey(clientId) + ':' + tableKey(programId) + ':' + tableKey(dayId);

/** Body measurements of one client key, one row per date. */
const bodyTable = (clientId: string) => 'body:' + tableKey(clientId);
const bodyProfileTable = (clientId: string) => 'body_profile:' + tableKey(clientId);
/** One row: the ration the trainer assigned to the client (built in ration/, shown in the client's «Рацион»). */
const rationTable = (clientId: string) => 'ration:' + tableKey(clientId);
interface RationRecord {
  plan: Record<string, unknown>;
  assignedAt: string;
  trainerName: string;
}
/** The ration as built (ration/src/core PlanResult): only a solved one of a reasonable size, kept as sent. */
const cleanRation = (plan: any): Record<string, unknown> | null => {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) return null;
  if (plan.solverStatus !== 'Optimal' || !plan.profile || typeof plan.profile !== 'object' || !Array.isArray(plan.days) || plan.days.length !== 7)
    return null;
  if (!plan.basket || typeof plan.basket !== 'object' || Array.isArray(plan.basket)) return null;
  return JSON.stringify(plan).length <= 200_000 ? plan : null;
};
/** Keys for «Команды» on iPhone (steps and weight from «Здоровье»): rows by the key's hash, and each owner's current one. */
const HEALTH_KEYS = 'health_keys';
const healthKeyOfTable = (owner: string) => 'health_key_of:' + tableKey(owner);
const BODY_FIELDS = { weight: [20, 400], waist: [40, 250], neck: [20, 70], hips: [50, 250], steps: [0, 100000], kcal: [0, 15000] } as const;
type BodyField = keyof typeof BODY_FIELDS;
interface BodyEntry {
  date: string;
  weight?: number | null;
  waist?: number | null;
  neck?: number | null;
  hips?: number | null;
  /** Steps walked on that date (usually entered the next morning). */
  steps?: number | null;
  /** Calories eaten on that date. */
  kcal?: number | null;
  updatedAt: string;
  recordedByRole?: Role;
  /** Came from «Здоровье» on iPhone through the key (steps, weight). */
  fromHealth?: boolean;
}
const ACTIVITY = ['low', 'light', 'moderate', 'high', 'extreme'];
interface BodyProfile {
  sex: 'm' | 'f';
  heightCm: number;
  birthYear: number;
  activity: string;
  updatedAt?: string;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
/** A workout with sets done and nothing saved for this long is over: the server records it by itself. */
const STALE_DRAFT_MS = 3 * 3600000;
const cleanNumber = (value: unknown, fallback = 0) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};
const text = (value: unknown, max: number) => String(value ?? '').trim().slice(0, max);
const validRole = (value: unknown): value is Role => value === 'trainer' || value === 'client';
const validSet = (s: any) =>
  s &&
  Number.isFinite(s.weight) &&
  s.weight >= 0 &&
  s.weight <= 1500 &&
  Number.isInteger(s.reps) &&
  s.reps >= 0 &&
  s.reps <= 1000 &&
  (s.rir === null || s.rir === undefined || (Number.isFinite(s.rir) && s.rir >= 0 && s.rir <= 10));
const cleanSet = (s: any): SetEntry => ({
  weight: Math.max(0, cleanNumber(s.weight)),
  reps: Math.max(0, Math.round(cleanNumber(s.reps))),
  rir: s.rir === null || s.rir === undefined ? null : Math.max(0, Math.min(10, Math.round(cleanNumber(s.rir)))),
});
/** Targets of an exercise added in the gym; null when they make no sense. */
const cleanExtra = (x: any): ExtraPlan | null => {
  const repMin = Math.round(Number(x?.repMin));
  const repMax = Math.round(Number(x?.repMax));
  const targetRir = Math.round(Number(x?.targetRir));
  if (!(repMin >= 1 && repMax >= repMin && repMax <= 100 && targetRir >= 0 && targetRir <= 6)) return null;
  return { repMin, repMax, targetRir, ...(x?.once === true ? { once: true } : {}) };
};
const randomId = () =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : Math.random().toString(36).slice(2) + Date.now().toString(36);

export function createHandler({ db, accounts, error, json, requireAuth, router, ai }: Sdk) {
  async function listAll<T>(table: string, max = 1000) {
    const items: Array<T & { id: string }> = [];
    let nextToken: string | undefined;
    do {
      const page = await db.list<T>(table, { limit: 100, nextToken });
      items.push(...page.items);
      nextToken = page.nextToken || undefined;
    } while (nextToken && items.length < max);
    return items;
  }
  async function first<T>(table: string) {
    const { items } = await db.list<T>(table, { limit: 1 });
    return items[0];
  }
  async function upsertSingle<T>(table: string, record: T) {
    const current = await first<T>(table);
    if (current) {
      const [ok] = await db.update(table, [{ id: current.id, record }]);
      if (!ok) throw new Error('Не удалось сохранить');
    } else {
      const [id] = await db.add(table, [record]);
      if (!id) throw new Error('Не удалось сохранить');
    }
  }
  async function getProfile(userId: string): Promise<Profile | null> {
    const p = await first<Profile>(profileTable(userId));
    return p ? { role: p.role, name: p.name, email: p.email, ...(p.avatar ? { avatar: p.avatar } : {}) } : null;
  }
  const clientsOf = (trainerId: string) => listAll<ClientRecord>(clientsTable(trainerId));
  async function findClient(trainerId: string, clientId: string) {
    return (await clientsOf(trainerId)).find((c) => c.clientId === clientId);
  }
  async function saveClient(trainerId: string, client: ClientRecord & { id: string }, patch: Partial<ClientRecord>) {
    const { id, ...record } = client;
    const [ok] = await db.update(clientsTable(trainerId), [{ id, record: { ...record, ...patch } }]);
    return ok;
  }
  /** Client keys of an account at each of its trainers. */
  async function keysOf(userId: string) {
    const coaches = await listAll<CoachRecord>(coachesTable(userId), 50);
    return coaches.map((c) => ({ ...c, clientId: c.clientId || userId }));
  }
  /**
   * The client's links to trainers that still count: a trainer who moved the client to the archive is left out
   * (the app shows «профиль в архиве», nothing can be read or recorded there). `archived` — every link is.
   */
  async function activeKeysOf(userId: string) {
    const all = await keysOf(userId);
    const active = [];
    for (const k of all) if (!(await findClient(k.trainerId, k.clientId))?.archived) active.push(k);
    return Object.assign(active, { archived: all.length > 0 && active.length === 0 });
  }
  async function hasAssignment(clientId: string, trainerId: string, programId: string) {
    const items = await listAll<AssignmentRecord>(assignmentsTable(clientId));
    return items.some((i) => i.trainerId === trainerId && i.programId === programId);
  }
  // Ownership comes from the stored program, never from a submitted client ID.
  async function workoutOwner(userId: string, trainerId: string, programId: string) {
    const [program] = await db.get<ProgramRecord>(programsTable(trainerId), [programId]);
    if (!program || program.trainerId !== trainerId) return null;
    const profile = await getProfile(userId);
    if (!profile) return null;
    let permitted = false;
    if (profile.role === 'trainer') {
      permitted = userId === trainerId && !!(await findClient(trainerId, program.clientId));
    } else {
      permitted =
        !program.archived &&
        (await activeKeysOf(userId)).some((k) => k.trainerId === trainerId && k.clientId === program.clientId);
    }
    // The hidden program of free workouts is not assigned to the client; its trainer may use it.
    if (!permitted || (!(program.free && profile.role === 'trainer') && !(await hasAssignment(program.clientId, trainerId, programId)))) return null;
    return { program, ownerId: program.clientId, role: profile.role, name: profile.name };
  }
  const AI_NOT_CONNECTED = 'Нейросеть не подключена: нужен ключ OPENROUTER_API_KEY в секретах Supabase.';
  /** One request to the model counted; a string when the day's limit is spent. */
  async function aiTurn(trainerId: string, today: string): Promise<string | { left: number }> {
    const usageT = 'ai-usage:' + trainerId;
    const usage = await first<{ date: string; count: number }>(usageT);
    const count = usage?.date === today ? usage.count : 0;
    if (count >= AI_DAILY_LIMIT) return `На сегодня запросов к нейросети больше нет (${AI_DAILY_LIMIT} в день).`;
    await upsertSingle(usageT, { date: today, count: count + 1 });
    return { left: AI_DAILY_LIMIT - count - 1 };
  }
  /** The exercises the model picks from: the client's programs first, then the trainer's own, then the base. */
  async function aiBaseOf(trainerId: string, clientId?: string): Promise<AiBase> {
    const own = await customExercises(trainerId);
    const all: Exercise[] = [...catalog, ...own];
    const inPrograms = clientId
      ? (await listAll<ProgramRecord>(programsTable(trainerId))).filter((p) => p.clientId === clientId && !p.archived)
      : [];
    const ids = Array.from(new Set(inPrograms.flatMap((p) => p.days.flatMap((d) => d.exercises.map((e) => e.exerciseId)))));
    const pick = (e: Exercise) => ({ id: e.id, name: e.name, muscleGroup: e.muscleGroup });
    return {
      client: ids.map((id) => all.find((e) => e.id === id)).filter((e): e is Exercise => !!e).map(pick),
      own: own.map(pick),
      common: catalog.map(pick),
    };
  }
  const aiKnown = (b: AiBase) => new Set([...b.client, ...b.own, ...b.common].map((e) => e.id));
  function aiFailed(e: unknown) {
    const why = (e as { why?: string }).why;
    console.error('ai', e);
    return error(
      why === 'nokey'
        ? AI_NOT_CONNECTED
        : why === 'key'
          ? 'Ключ OpenRouter не подошёл — проверьте секрет OPENROUTER_API_KEY.'
          : why === 'money'
            ? 'На счёте OpenRouter закончились деньги или лимит ключа.'
            : why === 'busy'
              ? 'Нейросеть сейчас занята — повторите через минуту.'
              : 'Нейросеть не ответила. Повторите или сделайте без неё.',
      502,
    );
  }

  /** The client's hidden program of free workouts (and of workouts brought from notes); created on first use. */
  async function freeProgramOf(trainerId: string, trainerName: string, client: ClientRecord) {
    const existing = (await listAll<ProgramRecord>(programsTable(trainerId))).find((p) => p.free && p.clientId === client.clientId);
    if (existing) return { id: (existing as ProgramRecord & { id: string }).id, program: existing as ProgramRecord, created: false };
    const at = nowIso();
    const record: ProgramRecord = {
      trainerId,
      trainerName,
      clientId: client.clientId,
      clientName: client.clientName,
      name: 'Без программы',
      days: [{ id: 'free', name: 'Свободная тренировка', exercises: [] }],
      createdAt: at,
      updatedAt: at,
      free: true,
    };
    const [id] = await db.add(programsTable(trainerId), [record]);
    return id ? { id, program: record, created: true } : null;
  }
  const withVisit = (visits: string[] | undefined, date: string) =>
    Array.from(new Set([...(visits || []), date])).sort().slice(-180);

  const exerciseRecord = (body: any, name: string) => ({
    name,
    muscleGroup: text(body?.muscleGroup, 60) || 'Другое',
    equipment: text(body?.equipment, 60) || 'Другое',
    muscles: cleanMuscles(body?.muscles),
  });

  async function customExercises(trainerId: string): Promise<Exercise[]> {
    const items = await listAll<Omit<Exercise, 'id'>>(customExercisesTable(trainerId), 500);
    return items.map((item) => ({
      id: 'custom:' + item.id,
      name: item.name,
      muscleGroup: item.muscleGroup,
      equipment: item.equipment,
      muscles: item.muscles,
      custom: true,
    }));
  }

  /**
   * Matches submitted workout exercises to the day's plan, one per planned exercise.
   * An entry may swap in another known exercise via `replaces`; names always come from the server.
   * Returns null when the list does not fit the plan.
   */
  async function matchPlan(trainerId: string, day: ProgramDay, submitted: SessionExercise[]) {
    const fromPlan = submitted.filter((e) => !e.extra);
    if (fromPlan.length !== day.exercises.length || submitted.length - fromPlan.length > 20) return null;
    const slots = fromPlan.map((e) => String(e.replaces || e.exerciseId));
    if (new Set(slots).size !== slots.length || slots.some((id) => !day.exercises.some((p) => p.exerciseId === id))) return null;
    const findKnown = knownExercises(trainerId);
    const out: SessionExercise[] = [];
    for (const e of submitted) {
      const id = String(e.exerciseId);
      const skipped = e.skipped === true ? { skipped: true } : {};
      const note = text(e.note, 200) ? { note: text(e.note, 200) } : {};
      if (e.extra) {
        const extra = cleanExtra(e.extra);
        const known = await findKnown(id);
        if (!extra || !known || day.exercises.some((p) => p.exerciseId === id)) return null;
        // The rest of a planned exercise's sets after a swap mid-exercise: kept only while that one is planned.
        const instead = String(e.extra.instead || '');
        if (instead && day.exercises.some((p) => p.exerciseId === instead)) extra.instead = instead;
        out.push({ exerciseId: id, exerciseName: known.name, extra, ...note, sets: e.sets });
        continue;
      }
      const planned = day.exercises.find((p) => p.exerciseId === String(e.replaces || e.exerciseId))!;
      if (id === planned.exerciseId) {
        out.push({ exerciseId: planned.exerciseId, exerciseName: planned.exerciseName, ...skipped, ...note, sets: e.sets });
        continue;
      }
      if (day.exercises.some((p) => p.exerciseId === id)) return null;
      const known = await findKnown(id);
      if (!known) return null;
      out.push({ exerciseId: id, exerciseName: known.name, replaces: planned.exerciseId, ...skipped, ...note, sets: e.sets });
    }
    if (new Set(out.map((e) => e.exerciseId)).size !== out.length) return null;
    return out;
  }

  /**
   * Workouts of one client started with this trainer and not finished (sets done, draft still open), newest first:
   * the gym opens the one under way, the client card offers to finish it. Those left open long ago are recorded
   * on the way (see finishStale) and go to `finished` instead.
   */
  async function openWorkouts(
    trainerId: string,
    clientId: string,
    maxAgeMs: number,
    all?: Array<ProgramRecord & { id: string }>,
    finished: AutoFinished[] = [],
  ) {
    const programs = (all || (await listAll<ProgramRecord>(programsTable(trainerId)))).filter((p) => p.clientId === clientId && !p.archived);
    const nowMs = Date.parse(nowIso());
    const out: OpenWorkout[] = [];
    for (const p of programs)
      for (const d of p.days) {
        const draft = await first<DraftRecord & { id: string }>(draftTable(clientId, p.id, d.id));
        if (!draft || draft.closed) continue;
        const recorded = await finishStale(p, p.id, d.id, draft);
        if (recorded) {
          finished.push(recorded);
          continue;
        }
        if (!(nowMs - Date.parse(draft.updatedAt) <= maxAgeMs)) continue;
        const done = draft.exercises.reduce((n, e) => n + e.sets.filter((x) => x.reps > 0).length, 0);
        if (done)
          out.push({
            trainerId,
            programId: p.id,
            programName: p.name,
            dayId: d.id,
            dayName: d.name,
            updatedAt: draft.updatedAt,
            done,
            ...(p.free ? { free: true } : {}),
          });
      }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /**
   * Writes a workout's draft only if it is still the version that was read (`current`): two phones saving in the
   * same moment cannot overwrite each other. False when the other one was first (read again and merge).
   */
  const writeDraft = (table: string, current: (DraftRecord & { id: string }) | undefined, record: DraftRecord) =>
    db.swap(table, current?.id ?? null, record, current ? current.revision ?? null : null);

  /**
   * Changes an open draft's entries after a program change (`programAt`: the program's new version); done again on
   * top of a save that came in meanwhile.
   */
  async function rewriteDraft(
    table: string,
    draft: (DraftRecord & { id: string }) | undefined,
    change: (list: SessionExercise[]) => SessionExercise[],
    programAt: string,
  ) {
    let d = draft;
    for (let attempt = 0; d && !d.closed && attempt < 5; attempt++) {
      const revision = randomId();
      const { id: _id, ...record } = d;
      if (await writeDraft(table, d, { ...record, exercises: change(d.exercises), revision, programAt })) return revision;
      d = await first<DraftRecord & { id: string }>(table);
    }
    return d?.revision || null;
  }

  /**
   * An open workout after `from` was replaced for good by `next`: the entry of that slot becomes the new exercise —
   * as it is when it was swapped in today already, empty when it was still the old one (its weights were the old
   * exercise's). Done sets of the old one (the other phone ticked them a moment ago, a workout open on another day)
   * stay as they were done: as today's swap in the new exercise's slot; so does a swap today to something else.
   */
  const takeSwap = (list: SessionExercise[], from: string, next: ProgramExercise): SessionExercise[] => {
    // Swapped mid-exercise today, the new one doing the remaining sets as an added exercise: that one becomes the
    // planned exercise as it is, the old one keeps only its done sets, for today.
    const rest = list.find((e) => e.extra && e.exerciseId === next.exerciseId);
    if (rest)
      return list.flatMap((e): SessionExercise[] => {
        if (e === rest) {
          const { extra: _x, ...plain } = e;
          return [plain];
        }
        if (e.extra || (e.replaces || e.exerciseId) !== from) return [e];
        const done = e.sets.filter((x) => x.reps > 0);
        if (!done.length) return [];
        const { replaces: _r, skipped: _s, ...plain } = e;
        return [{ ...plain, extra: { repMin: next.repMin, repMax: next.repMax, targetRir: next.targetRir, once: true }, sets: done }];
      });
    return list.map((e): SessionExercise => {
      if (e.extra || (e.replaces || e.exerciseId) !== from) return e;
      const { replaces: _r, ...plain } = e;
      if (e.exerciseId === next.exerciseId) return plain;
      if (e.exerciseId !== from || e.sets.some((x) => x.reps > 0)) return { ...plain, replaces: next.exerciseId };
      return { ...plain, exerciseId: next.exerciseId, exerciseName: next.exerciseName, sets: e.sets.map(() => ({ weight: 0, reps: 0, rir: null })) };
    });
  };

  /**
   * A client whose set is recorded without «Я в зале» / «Пришёл» (by herself, or by the trainer who opened her from the
   * client card) is marked in the gym, so she is in «Зал» and the visit counts. Not when she is already marked.
   */
  async function checkInByRecording(trainerId: string, clientId: string, localDay: unknown) {
    const client = await findClient(trainerId, clientId);
    if (!client || (client.checkedInAt && Date.parse(nowIso()) - Date.parse(client.checkedInAt) < 12 * 3600000)) return;
    const date = DATE_RE.test(String(localDay || '')) ? String(localDay) : nowIso().slice(0, 10);
    await saveClient(trainerId, client, { checkedInAt: nowIso(), visits: withVisit(client.visits, date) });
  }
  /** Sets recorded since `since` (a check-in): a workout finished after it, or one open with sets saved after it. */
  async function recordedSince(trainerId: string, clientId: string, since: string) {
    const from = Date.parse(since) - 60000;
    if (!Number.isFinite(from)) return true;
    const sessions = await listAll<SessionRecord>(sessionsTable(clientId), 400);
    if (sessions.some((x) => x.trainerId === trainerId && Date.parse(x.completedAt) >= from)) return true;
    return (await openWorkouts(trainerId, clientId, Date.parse(nowIso()) - from)).length > 0;
  }
  const doneCount = (list: SessionExercise[] | undefined) => (list || []).reduce((n, e) => n + e.sets.filter((x) => x.reps > 0).length, 0);

  /** Done sets of a workout as its record keeps them, with the muscles of own exercises. */
  /** Comments on exercises with no done set: not lost with the exercise, kept with the workout. */
  function skippedNotesOf(entries: SessionExercise[], performed: SessionExercise[]): SkippedNote[] {
    return entries
      .filter((e) => text(e.note, 200) && !performed.some((p) => p.exerciseId === e.exerciseId))
      .map((e) => ({ exerciseId: e.exerciseId, exerciseName: e.exerciseName, note: text(e.note, 200) }));
  }

  /** «В прошлый раз» shows a comment left on an exercise not done; its last sets stay the weight hints. */
  async function noteOnLast(ownerId: string, notes: SkippedNote[], completedAt: string) {
    for (const n of notes) {
      const lastT = lastResultTable(ownerId, n.exerciseId);
      const last = await first<{ sets?: SetEntry[]; completedAt?: string; noteAt?: string }>(lastT);
      if ((last?.completedAt && last.completedAt > completedAt) || (last?.noteAt && last.noteAt > completedAt)) continue;
      await upsertSingle(lastT, {
        sets: last?.sets || [],
        ...(last?.completedAt ? { completedAt: last.completedAt } : {}),
        note: n.note,
        noteAt: completedAt,
      });
    }
  }

  /**
   * Last recorded sets of an exercise for a client: reads `last:`, and when it has no sets (e.g. a note-only row
   * prevented an update, or `last:` fell out of sync with history) falls back to `sessions` once and heals `last:`.
   */
  function lastResultReader(ownerId: string) {
    let history: Promise<SessionRecord[]> | null = null;
    const sessions = () =>
      (history ||= listAll<SessionRecord>(sessionsTable(ownerId), 400).then((list) =>
        list.sort((a, b) => b.completedAt.localeCompare(a.completedAt)),
      ));
    return async (exerciseId: string): Promise<{ sets: SetEntry[]; completedAt?: string; note?: string } | undefined> => {
      const lastT = lastResultTable(ownerId, exerciseId);
      const last = await first<{ sets?: SetEntry[]; completedAt?: string; note?: string; noteAt?: string }>(lastT);
      if (last?.sets?.length) return { ...last, sets: last.sets };
      const all = await sessions();
      let found: SessionExercise | undefined;
      const hit = all.find((s) => (found = s.exercises.find((x) => x.exerciseId === exerciseId && x.sets.length > 0)));
      if (!hit || !found) return last ? { ...last, sets: last.sets || [] } : undefined;
      const note = last?.note && (!last.noteAt || last.noteAt >= hit.completedAt) ? last.note : found.note;
      const healed = {
        sets: found.sets,
        completedAt: hit.completedAt,
        ...(note ? { note } : {}),
        ...(last?.noteAt && note === last.note ? { noteAt: last.noteAt } : {}),
      };
      await upsertSingle(lastT, healed);
      return healed;
    };
  }

  async function performedOf(trainerId: string, day: ProgramDay | undefined, entries: SessionExercise[]) {
    const performed = entries
      .map(({ skipped: _skipped, extra: _extra, ...e }) => ({ ...e, sets: e.sets.filter((s) => s.reps > 0).map(cleanSet) }))
      .filter((e) => e.sets.length > 0);
    const findKnown = knownExercises(trainerId);
    for (const e of performed) {
      if (exerciseRules[e.exerciseId]) continue;
      const planned = day?.exercises.find((p) => p.exerciseId === e.exerciseId)?.muscles;
      const known = planned?.length ? null : await findKnown(e.exerciseId);
      const muscles = planned?.length ? planned : known?.muscles?.length ? known.muscles : groupMuscles(known?.muscleGroup);
      if (muscles.length) (e as SessionExercise).muscles = cleanMuscles(muscles);
    }
    return performed;
  }

  /**
   * Records a workout whose draft has just been closed with `sessionId`, and what follows from it: the last results
   * behind the weight hints, the client's insights and visit, the program's next day. A workout dated before one
   * recorded already (left open, finished later) joins the history without taking the later one's place.
   * Null when the record could not be written: the draft is then opened again as it was.
   */
  async function recordWorkout(o: {
    access: { program: ProgramRecord; ownerId: string; role: Role; name?: string };
    table: string;
    trainerId: string;
    programId: string;
    day: ProgramDay;
    sessionId: string;
    completedAt: string;
    feedback: string;
    matched: SessionExercise[];
    performed: SessionExercise[];
    before: (DraftRecord & { id: string }) | undefined;
    localDate?: unknown;
    /** Recorded by the server after a long pause, not by a person: nothing added in the gym joins the program. */
    auto?: boolean;
  }) {
    const { access, table, trainerId, programId, day, sessionId, completedAt, feedback, matched, performed } = o;
    const { program, ownerId } = access;
    const dayId = day.id;
    const session: SessionRecord = {
      recordedByRole: access.role,
      recordedByName: access.name,
      ...(o.auto ? { autoFinished: true } : {}),
      feedback,
      trainerId,
      programId,
      programName: program.name,
      dayId,
      dayName: day.name,
      completedAt,
      exercises: performed,
    };
    const skipped = skippedNotesOf(matched, performed);
    if (skipped.length) session.skippedNotes = skipped;
    // Personal records: against every earlier workout of this client (all trainers).
    const earlier = (await listAll<SessionRecord>(sessionsTable(ownerId), 400)).filter((s) => s.completedAt < completedAt);
    const equipmentOf = equipmentLookup(trainerId);
    const withEquipment = await Promise.all(performed.map(async (e) => ({ ...e, equipment: await equipmentOf(e.exerciseId) })));
    const records = sessionRecords(earlier, { exercises: withEquipment });
    const [added] = await db.add(sessionsTable(ownerId), [session], [sessionId]).catch(() => [null]);
    if (!added) {
      // Not recorded: the workout is opened again as it was.
      const now = await first<DraftRecord & { id: string }>(table);
      if (now?.sessionId === sessionId) {
        const { id: _id, ...restored } = o.before || ({ exercises: matched, updatedAt: nowIso() } as DraftRecord & { id: string });
        await writeDraft(table, now, { ...restored, closed: false, revision: randomId() });
      }
      return null;
    }
    // The weight hints come from the latest workout with the exercise.
    for (const e of performed) {
      const lastT = lastResultTable(ownerId, e.exerciseId);
      const last = await first<{ completedAt?: string }>(lastT);
      if (last?.completedAt && last.completedAt > completedAt) continue;
      await upsertSingle(lastT, { sets: e.sets, completedAt, ...(e.note ? { note: e.note } : {}) });
    }
    await noteOnLast(ownerId, skipped, completedAt);
    const client = await findClient(trainerId, ownerId);
    const date = DATE_RE.test(String(o.localDate || '')) ? String(o.localDate) : completedAt.slice(0, 10);
    const latest = !client?.latestCompletedAt || client.latestCompletedAt <= completedAt;
    await refreshInsights(trainerId, ownerId, {
      ...(latest ? { latestSessionId: sessionId, latestCompletedAt: completedAt, needsReview: access.role === 'client' } : {}),
      visits: withVisit(client?.visits, date),
    });
    // The program as it is now: changed meanwhile (a replacement «насовсем» from the other phone, the editor),
    // those changes stay — only the next day, the dates and the exercises joined here are written.
    const [fresh] = await db.get<ProgramRecord>(programsTable(trainerId), [programId]);
    const now = fresh || program;
    const nowDay = now.days.find((d) => d.id === dayId) || day;
    const idx = now.days.findIndex((d) => d.id === dayId);
    const nextDayId = now.days[(idx + 1) % now.days.length].id;
    // A later workout of this program was recorded already: the next day stays as that one set it.
    const latestHere = !now.lastCompletedAt || now.lastCompletedAt <= completedAt;
    // Exercises the trainer added in the gym and did join the program day, each after the planned
    // exercise it followed in the journal; the planned ones keep their order.
    const joined =
      now.free || access.role !== 'trainer' || o.auto ? [] : matched.filter((e) => e.extra && !e.extra.once && performed.some((p) => p.exerciseId === e.exerciseId));
    let days = now.days;
    if (joined.length && idx >= 0 && nowDay.exercises.length + joined.length <= 30) {
      const findKnown = knownExercises(trainerId);
      const after = new Map<string, ProgramExercise[]>();
      let prev = '';
      for (const e of matched) {
        if (!e.extra) prev = String(e.replaces || e.exerciseId);
        else if (joined.includes(e)) {
          const known = await findKnown(e.exerciseId);
          if (known) after.set(prev, [...(after.get(prev) || []), toProgramExercise({ ...e.extra, sets: e.sets.length }, known)]);
        }
      }
      const exercises = [...(after.get('') || []), ...nowDay.exercises.flatMap((p) => [p, ...(after.get(p.exerciseId) || [])])];
      days = now.days.map((d) => (d.id === dayId ? { ...d, exercises } : d));
    }
    if (!latestHere && days === now.days) return { records, updated: true };
    const { id: _drop, ...rest } = now as ProgramRecord & { id?: string };
    const [updated] = await db.update(programsTable(trainerId), [
      {
        id: programId,
        record: {
          ...rest,
          // A change of the program now (a workout may be dated back to its last set).
          ...(days !== now.days ? { days, updatedAt: nowIso() } : {}),
          ...(latestHere
            ? {
                nextDayId,
                lastCompletedAt: completedAt,
                lastRecordedByRole: access.role,
                // A free workout is remembered as the starting point of the next one.
                ...(now.free
                  ? {
                      lastFree: matched
                        .filter((e) => e.extra)
                        .map((e) => ({
                          exerciseId: e.exerciseId,
                          exerciseName: e.exerciseName,
                          sets: e.sets.length,
                          repMin: e.extra!.repMin,
                          repMax: e.extra!.repMax,
                          targetRir: e.extra!.targetRir,
                        })),
                    }
                  : {}),
              }
            : {}),
        },
      },
    ]);
    return { records, updated: !!updated };
  }

  /**
   * A workout left open — sets done, nothing saved for STALE_DRAFT_MS: nobody pressed «Завершить», the client went
   * home — is recorded by itself, dated to its last save. Done whenever its open draft is read on the way (the
   * client's app, the client card, the gym, the journal), so it never hangs unfinished till next week.
   * Null when there is nothing to record or it cannot be recorded as it is (left to the journal).
   */
  async function finishStale(
    program: ProgramRecord,
    programId: string,
    dayId: string,
    draft?: (DraftRecord & { id: string }) | null,
  ): Promise<AutoFinished | null> {
    const table = draftTable(program.clientId, programId, dayId);
    const current = draft === undefined ? await first<DraftRecord & { id: string }>(table) : draft;
    if (!current || current.closed || !doneCount(current.exercises)) return null;
    const lastAt = Date.parse(current.updatedAt);
    if (!(Date.parse(nowIso()) - lastAt > STALE_DRAFT_MS)) return null;
    const day = program.days.find((d) => d.id === dayId);
    if (!day) return null;
    const trainerId = program.trainerId;
    const matched = await matchPlan(trainerId, day, fitPlan(day.exercises, current.exercises || []));
    if (!matched) return null;
    const performed = await performedOf(trainerId, day, matched);
    if (!performed.length) return null;
    const completedAt = new Date(lastAt).toISOString();
    const sessionId = randomId();
    const role: Role = current.updatedByRole || 'client';
    const feedback = current.feedback || '';
    const closed: DraftRecord = {
      exercises: matched.map((e) => ({ ...e, sets: e.sets.map(cleanSet) })),
      updatedAt: completedAt,
      closed: true,
      revision: randomId(),
      sessionId,
      closedAt: nowIso(),
      feedback,
      updatedByRole: role,
      autoClosed: true,
    };
    // Saved this very moment (somebody is recording after all), or recorded by another request: left as it is.
    if (!(await writeDraft(table, current, closed))) return null;
    const done = await recordWorkout({
      access: { program, ownerId: program.clientId, role },
      table,
      trainerId,
      programId,
      day,
      sessionId,
      completedAt,
      feedback,
      matched,
      performed,
      before: current,
      localDate: current.localDate,
      auto: true,
    });
    return done ? { programId, dayId, dayName: day.name, completedAt, done: doneCount(performed) } : null;
  }

  /**
   * Every workout of one program left open long ago, recorded (see finishStale). Those recorded by the server a moment
   * ago are told too: by another request, or by an earlier load of this journal whose answer was dropped.
   */
  async function finishStaleOf(program: ProgramRecord, programId: string) {
    const drafts = await Promise.all(program.days.map((d) => first<DraftRecord & { id: string }>(draftTable(program.clientId, programId, d.id))));
    const nowMs = Date.parse(nowIso());
    const out: AutoFinished[] = [];
    for (const [i, d] of program.days.entries()) {
      const draft = drafts[i];
      if (!draft) continue;
      if (draft.closed) {
        if (draft.autoClosed && draft.sessionId && nowMs - Date.parse(draft.closedAt || '') < 2 * 60000)
          out.push({ programId, dayId: d.id, dayName: d.name, completedAt: draft.updatedAt, done: doneCount(draft.exercises) });
        continue;
      }
      const recorded = await finishStale(program, programId, d.id, draft);
      if (recorded) out.push(recorded);
    }
    return out;
  }

  /** The entries a phone started from (sent with each save, so a save made from an older version is merged); null when unusable. */
  const baseOf = (x: unknown): SessionExercise[] | null =>
    Array.isArray(x) &&
    x.length <= 60 &&
    x.every((e) => e && typeof e.exerciseId === 'string' && Array.isArray(e.sets) && e.sets.length <= 10 && e.sets.every(validSet))
      ? (x as SessionExercise[])
      : null;

  /**
   * Entries from a phone that was still recording when the other phone finished the workout: they go into that
   * workout's record (up to 12 hours after it was finished). Null when there is no such record.
   */
  async function addToFinished(
    access: { program: ProgramRecord; ownerId: string; role: Role },
    table: string,
    first0: DraftRecord & { id: string },
    base: SessionExercise[] | null,
    submitted: SessionExercise[],
    feedbackIn: string,
    baseFeedback: unknown,
  ) {
    let current: (DraftRecord & { id: string }) | undefined = first0;
    for (let attempt = 0; attempt < 6; attempt++) {
      if (attempt) current = await first<DraftRecord & { id: string }>(table);
      if (!current?.closed || !current.sessionId) return null;
      const finishedAt = Date.parse(current.closedAt || current.updatedAt);
      if (!(Date.parse(nowIso()) - finishedAt <= 12 * 3600000)) return null;
      const sessionsT = sessionsTable(access.ownerId);
      let [session] = await db.get<SessionRecord>(sessionsT, [current.sessionId]);
      // Finished this very moment: its record is being written.
      for (let wait = 0; !session && wait < 6 && Date.parse(nowIso()) - finishedAt < 15000; wait++) {
        await new Promise((r) => setTimeout(r, 400));
        [session] = await db.get<SessionRecord>(sessionsT, [current.sessionId]);
      }
      if (!session) return null;
      const before = current.exercises || [];
      const findKnown = knownExercises(session.trainerId);
      const merged: SessionExercise[] = [];
      for (const e of mergeEntries(base, submitted, before)) {
        const known = await findKnown(e.exerciseId);
        if (known) merged.push({ ...e, exerciseName: known.name, sets: e.sets.map(cleanSet) });
        else if (before.some((x) => x.exerciseId === e.exerciseId)) merged.push({ ...e, sets: e.sets.map(cleanSet) });
      }
      const feedback = text(mergeText(typeof baseFeedback === 'string' ? baseFeedback : null, feedbackIn, current.feedback || ''), 500);
      if (!doneDiffers(before, merged) && feedback === (current.feedback || ''))
        return { revision: current.revision || null, merged: before, amended: false };
      const day = access.program.days.find((d) => d.id === session.dayId);
      const performed = await performedOf(session.trainerId, day, merged);
      if (!performed.length) return { revision: current.revision || null, merged: before, amended: false };
      const revision = randomId();
      const { id: _draftId, ...draftRest } = current;
      if (!(await writeDraft(table, current, { ...draftRest, exercises: merged, feedback, revision }))) continue;
      const { id: _sid, skippedNotes: _was, ...sessionRest } = session as SessionRecord & { id?: string };
      const skipped = skippedNotesOf(merged, performed);
      await db.update(sessionsT, [
        { id: current.sessionId, record: { ...sessionRest, exercises: performed, feedback, ...(skipped.length ? { skippedNotes: skipped } : {}) } },
      ]);
      for (const e of performed) {
        const lastT = lastResultTable(access.ownerId, e.exerciseId);
        const last = await first<{ completedAt?: string }>(lastT);
        if (!last?.completedAt || last.completedAt <= session.completedAt)
          await upsertSingle(lastT, { sets: e.sets, completedAt: session.completedAt, ...(e.note ? { note: e.note } : {}) });
      }
      await noteOnLast(access.ownerId, skipped, session.completedAt);
      await refreshInsights(session.trainerId, access.ownerId, access.role === 'client' ? { needsReview: true } : {});
      return { revision, merged, amended: true };
    }
    return null;
  }

  /** Finds a catalog exercise or one of the trainer's own; own exercises are read once per call site. */
  function knownExercises(trainerId: string) {
    let custom: Promise<Exercise[]> | null = null;
    return async (id: string): Promise<Exercise | undefined> => {
      const known = catalog.find((c) => c.id === id);
      if (known || !id.startsWith('custom:')) return known;
      custom ||= customExercises(trainerId);
      return (await custom).find((c) => c.id === id);
    };
  }
  /** The drawings a trainer picked for exercises (shown to the trainer and the trainer's clients). */
  async function artOf(trainerId: string): Promise<Record<string, string>> {
    return (await first<{ map?: Record<string, string> }>(exerciseArtTable(trainerId)))?.map || {};
  }
  const withArt = <T extends { id?: string; exerciseId?: string }>(e: T, art: Record<string, string>): T => {
    const a = art[e.exerciseId || e.id || ''];
    return a ? { ...e, art: a } : e;
  };
  /** Workouts a week, kept only when it differs from the number of workouts in the program. */
  const perWeekOf = (v: unknown, days: number) => {
    const n = Math.round(Number(v));
    return Number.isFinite(n) && n >= 1 && n <= 7 && n !== Math.min(days, 7) ? n : undefined;
  };
  /** Program entry for `known` with the submitted targets; muscles from the rules, the trainer's choice or the group. */
  const toProgramExercise = (e: any, known: Exercise): ProgramExercise => ({
    exerciseId: known.id,
    exerciseName: known.name,
    muscles:
      exerciseRules[known.id]?.primary ||
      (cleanMuscles(e.muscles).length
        ? cleanMuscles(e.muscles)
        : known.muscles?.length
          ? known.muscles
          : groupMuscles(known.muscleGroup)),
    sets: Math.round(cleanNumber(e.sets, 3)),
    repMin: Math.round(cleanNumber(e.repMin, 8)),
    repMax: Math.round(cleanNumber(e.repMax, 12)),
    targetRir: Math.max(0, Math.min(6, Math.round(cleanNumber(e.targetRir, 2)))),
  });

  /** Looks up equipment (plates or kilograms in the journal) for catalog and the trainer's own exercises. */
  function equipmentLookup(trainerId: string) {
    let custom: Promise<Exercise[]> | null = null;
    return async (exerciseId: string) => {
      const known = catalog.find((c) => c.id === exerciseId);
      if (known) return known.equipment;
      if (!exerciseId.startsWith('custom:')) return '';
      custom ||= customExercises(trainerId);
      return (await custom).find((c) => c.id === exerciseId)?.equipment || '';
    };
  }

  /** Validates and normalises submitted program days. Returns an error string or clean days. */
  async function cleanDays(trainerId: string, input: unknown): Promise<string | ProgramDay[]> {
    const days = Array.isArray(input) ? (input as ProgramDay[]) : [];
    if (!days.length || days.length > 14) return 'Добавьте от 1 до 14 тренировок.';
    if (days.some((d) => !d?.name?.trim() || !Array.isArray(d.exercises) || !d.exercises.length))
      return 'Добавьте название и упражнения в каждую тренировку.';
    if (
      days.some(
        (d) =>
          d.exercises.length > 30 ||
          d.exercises.some(
            (e) =>
              !Number.isInteger(e.sets) ||
              e.sets < 1 ||
              e.sets > 10 ||
              !Number.isInteger(e.repMin) ||
              !Number.isInteger(e.repMax) ||
              e.repMin < 1 ||
              e.repMax < e.repMin ||
              e.repMax > 1000 ||
              !Number.isFinite(e.targetRir) ||
              e.targetRir < 0 ||
              e.targetRir > 6,
          ),
      )
    )
      return 'Проверьте подходы (1–10), диапазон повторов и RIR (0–6).';
    const available: Exercise[] = [...catalog, ...(await customExercises(trainerId))];
    if (days.some((d) => d.exercises.some((e) => !available.some((k) => k.id === e.exerciseId))))
      return 'Выберите упражнения из доступной базы.';
    const seen = new Set<string>();
    const cleaned = days.map((day, i) => {
      let id = String(day.id || '').trim().slice(0, 80) || 'day-' + (i + 1);
      if (seen.has(id)) id = 'day-' + randomId();
      seen.add(id);
      return {
        id,
        name: day.name.trim().slice(0, 80),
        exercises: day.exercises.map((e) => {
          const known = available.find((k) => k.id === e.exerciseId)!;
          return toProgramExercise(e, known);
        }),
      };
    });
    const issue = programIssue(cleaned);
    return issue || cleaned;
  }

  async function refreshInsights(trainerId: string, clientId: string, patch: Partial<ClientRecord> = {}) {
    const client = await findClient(trainerId, clientId);
    if (!client) return;
    const sessions = (await listAll<SessionRecord>(sessionsTable(clientId), 400)).filter(
      (s) => s.trainerId === trainerId,
    );
    await saveClient(trainerId, client, {
      ...patch,
      visits: patch.visits || client.visits,
      insights: clientInsights(sessions, new Date(nowIso()).getTime()),
    });
  }

  /** True when an account holds nothing: no profile, a trainer without clients or programs, a client without trainers or workouts. */
  async function accountIsEmpty(userId: string) {
    const p = await getProfile(userId);
    if (!p) return true;
    if (p.role === 'trainer')
      return !(await db.list(clientsTable(userId), { limit: 1 })).items.length && !(await db.list(programsTable(userId), { limit: 1 })).items.length;
    return !(await keysOf(userId)).length && !(await db.list(sessionsTable(userId), { limit: 1 })).items.length;
  }

  /** Connects a client account to the trainer of an unused invite; returns an error text on failure. */
  async function connectByInvite(userId: string, profile: Profile, code: string, invite: InviteRecord & { id: string }) {
    if ((await keysOf(userId)).some((k) => k.trainerId === invite.trainerId)) return 'Вы уже подключены к этому тренеру.';
    const connectedAt = nowIso();
    let clientKey = userId;
    if (invite.clientId) {
      const client = await findClient(invite.trainerId, invite.clientId);
      if (!client) return 'Тренер удалил этого клиента.';
      if (client.userId) return 'Этот клиент уже подключён.';
      clientKey = client.clientId;
      await saveClient(invite.trainerId, client, { userId, clientEmail: profile.email, connectedAt });
    } else {
      const [link] = await db.add(clientsTable(invite.trainerId), [
        { clientId: userId, userId, clientName: invite.clientName || profile.name, clientEmail: profile.email, connectedAt } satisfies ClientRecord,
      ]);
      if (!link) return 'Не удалось подключить клиента.';
    }
    const [coachLink] = await db.add(coachesTable(userId), [
      { trainerId: invite.trainerId, trainerName: invite.trainerName, connectedAt, clientId: clientKey } satisfies CoachRecord,
    ]);
    if (!coachLink) return 'Не удалось подключить тренера.';
    const { id, ...record } = invite;
    await db.update(inviteTable(code), [{ id, record: { ...record, usedBy: userId } }]);
    return null;
  }

  const trainerOnly = async (ctx: Ctx) => {
    const profile = await getProfile(ctx.user!.userId);
    return profile?.role === 'trainer' ? profile : null;
  };

  /** Client keys whose measurements the caller may see and edit: the trainer's client, or the client's own keys. */
  async function bodyKeys(ctx: Ctx, clientId: unknown) {
    const userId = ctx.user!.userId;
    const profile = await getProfile(userId);
    if (profile?.role === 'trainer') {
      const id = text(clientId, 200);
      return id && (await findClient(userId, id)) ? { role: profile.role, keys: [id] } : null;
    }
    if (profile?.role !== 'client') return null;
    const active = await activeKeysOf(userId);
    if (active.archived) return null;
    const keys = active.map((k) => k.clientId);
    return { role: profile.role, keys: keys.length ? Array.from(new Set(keys)) : [userId] };
  }
  const bodyNumber = (v: unknown, [lo, hi]: readonly [number, number]) => {
    if (v === null || v === '') return null;
    const n = Math.round(Number(v) * 10) / 10;
    return Number.isFinite(n) && n >= lo && n <= hi ? n : undefined;
  };

  /** One day's measurements put into every table of the person (`keys`): fields not sent stay as they were. */
  async function writeBody(keys: string[], date: string, patch: Partial<Record<BodyField, number | null>>, role: Role, fromHealth = false) {
    const updatedAt = nowIso();
    let entry: BodyEntry | null = null;
    for (const key of keys) {
      const table = bodyTable(key);
      const current = (await listAll<BodyEntry>(table, 2000)).find((e) => e.date === date);
      if (current) {
        const { id, ...record } = current;
        entry = { ...record, ...patch, updatedAt, recordedByRole: role, ...(fromHealth ? { fromHealth } : {}) };
        const [ok] = await db.update(table, [{ id, record: entry }]);
        if (!ok) return null;
      } else {
        entry = { date, ...patch, updatedAt, recordedByRole: role, ...(fromHealth ? { fromHealth } : {}) };
        const [id] = await db.add(table, [entry]);
        if (!id) return null;
      }
    }
    return entry;
  }

  // ---- «Здоровье» on iPhone through «Команды»: a personal key lets a shortcut send steps and weight. ----
  const sha256 = async (value: string) =>
    Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  interface HealthKey {
    /** A client with an account (her own measurements), or a trainer's client (the trainer made the key). */
    userId?: string;
    trainerId?: string;
    clientId?: string;
    timeZone: string;
    createdAt: string;
  }
  /** Whose key: the client herself, or a client of the signed-in trainer. */
  async function healthOwner(ctx: Ctx, clientId: unknown) {
    const userId = ctx.user!.userId;
    const profile = await getProfile(userId);
    if (profile?.role === 'trainer') {
      const id = text(clientId, 200);
      return id && (await findClient(userId, id)) ? { owner: 'trainer:' + userId + ':' + id, key: { trainerId: userId, clientId: id } } : null;
    }
    if (profile?.role === 'client') return { owner: 'user:' + userId, key: { userId } };
    return null;
  }
  const validZone = (tz: unknown) => {
    const zone = text(tz, 64);
    try {
      new Intl.DateTimeFormat('en-CA', { timeZone: zone });
      return zone || 'Europe/Moscow';
    } catch {
      return 'Europe/Moscow';
    }
  };
  /** yyyy-mm-dd now in a time zone. */
  const dateIn = (timeZone: string) =>
    new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(nowIso()));
  /** A number as «Команды» may send it: 8532, "8 532", "72,4". */
  const looseNumber = (v: unknown) => {
    if (typeof v === 'number') return v;
    if (typeof v !== 'string') return NaN;
    const t = v.replace(/[\s\u00a0\u202f]/g, '').replace(',', '.');
    return t ? Number(t) : NaN;
  };

  return router({
    'GET /api/_healthcheck': [async () => json({ message: 'Success' })],

    'GET /api/me': [
      requireAuth(),
      async (ctx: Ctx) => json({ profile: await getProfile(ctx.user!.userId) }),
    ],

    'POST /api/profile': [
      requireAuth(),
      async (ctx: Ctx) => {
        if (!validRole(ctx.body?.role)) return error('Выберите роль тренера или клиента.', 400);
        const existing = await first<Profile>(profileTable(ctx.user!.userId));
        if (existing) return json({ profile: existing });
        const profile: Profile = {
          role: ctx.body.role,
          name:
            text(ctx.body.name, 60) ||
            ctx.user!.name ||
            (ctx.user!.email || '').split('@')[0] ||
            (ctx.body.role === 'trainer' ? 'Тренер' : 'Клиент'),
          email: ctx.user!.email || '',
        };
        const [id] = await db.add(profileTable(ctx.user!.userId), [profile]);
        return id ? json({ profile }) : error('Не удалось создать профиль.', 500);
      },
    ],

    /**
     * A role picked by mistake can be changed while the account is still empty:
     * a trainer without clients or programs, a client without trainers or workouts.
     */
    /** The trainer's own picture (one of src/ui/avatars.tsx; empty for the initial letter). Clients see it too. */
    'POST /api/profile/avatar': [
      requireAuth(),
      async (ctx: Ctx) => {
        const current = await first<Profile>(profileTable(ctx.user!.userId));
        if (!current || current.role !== 'trainer') return error('Аватарку выбирает тренер.', 403);
        const avatar = typeof ctx.body?.avatar === 'string' ? ctx.body.avatar : '';
        if (avatar && !/^[a-z-]{1,24}$/.test(avatar)) return error('Нет такой аватарки.', 400);
        const { id, avatar: _old, ...rest } = current;
        const record: Profile = { ...rest, ...(avatar ? { avatar } : {}) };
        const [ok] = await db.update(profileTable(ctx.user!.userId), [{ id, record }]);
        return ok ? json({ profile: await getProfile(ctx.user!.userId) }) : error('Не удалось сохранить.', 500);
      },
    ],

    'POST /api/profile/role': [
      requireAuth(),
      async (ctx: Ctx) => {
        const userId = ctx.user!.userId;
        if (!validRole(ctx.body?.role)) return error('Выберите роль тренера или клиента.', 400);
        const current = await first<Profile>(profileTable(userId));
        if (!current) return error('Сначала создайте профиль.', 400);
        if (current.role === ctx.body.role) return json({ profile: { role: current.role, name: current.name, email: current.email } });
        if (!(await accountIsEmpty(userId))) return error('В аккаунте уже есть данные — роль сменить нельзя. Войдите с другой почтой.', 409);
        const { id, ...record } = current;
        const profile: Profile = { ...record, role: ctx.body.role };
        const [ok] = await db.update(profileTable(userId), [{ id, record: profile }]);
        return ok ? json({ profile }) : error('Не удалось сменить роль.', 500);
      },
    ],

    'GET /api/clients': [
      requireAuth(),
      async (ctx: Ctx) => {
        if (!(await trainerOnly(ctx))) return error('Доступ только для тренера.', 403);
        const trainerId = ctx.user!.userId;
        const clients: any[] = (await clientsOf(trainerId)).map(({ id: _id, ...c }) => ({
          ...c,
          userId: c.userId === undefined ? c.clientId : c.userId,
        }));
        // In the gym now: the workout under way (also a free one, or one left after a reload) opens by itself.
        const nowMs = Date.parse(nowIso());
        const present = clients.filter((c) => c.checkedInAt && nowMs - Date.parse(c.checkedInAt) < 12 * 3600000);
        const programs = present.length ? await listAll<ProgramRecord>(programsTable(trainerId)) : [];
        for (const c of present) {
          // A workout left from an earlier visit is recorded on the way: the gym opens the next one.
          const finished: AutoFinished[] = [];
          const [live] = await openWorkouts(trainerId, c.clientId, 12 * 3600000, programs, finished);
          if (live) c.live = live;
          if (finished.length) {
            c.autoFinished = finished;
            const fresh = await findClient(trainerId, c.clientId);
            if (fresh) for (const k of ['visits', 'latestSessionId', 'latestCompletedAt', 'needsReview', 'insights'] as const) c[k] = fresh[k];
          }
        }
        return json({ clients });
      },
    ],

    'POST /api/clients': [
      requireAuth(),
      async (ctx: Ctx) => {
        if (!(await trainerOnly(ctx))) return error('Доступ только для тренера.', 403);
        const clientName = text(ctx.body?.clientName, 80);
        if (!clientName) return error('Введите имя клиента.', 400);
        const at = nowIso();
        const client: ClientRecord = {
          clientId: 'c-' + randomId(),
          clientName,
          clientEmail: '',
          userId: null,
          connectedAt: at,
          createdAt: at,
          visits: [],
          checkedInAt: null,
          notes: { goal: text(ctx.body?.goal, 300) },
        };
        const [id] = await db.add(clientsTable(ctx.user!.userId), [client]);
        return id ? json({ client }, 201) : error('Не удалось добавить клиента.', 500);
      },
    ],

    'POST /api/client/:clientId/update': [
      requireAuth(),
      async (ctx: Ctx) => {
        if (!(await trainerOnly(ctx))) return error('Доступ только для тренера.', 403);
        const client = await findClient(ctx.user!.userId, ctx.params.clientId);
        if (!client) return error('Клиент не найден.', 404);
        const b = ctx.body || {};
        const patch: Partial<ClientRecord> = {};
        if (b.clientName !== undefined) {
          const name = text(b.clientName, 80);
          if (!name) return error('Имя не может быть пустым.', 400);
          patch.clientName = name;
        }
        if (b.notes) {
          const restrictions = cleanRestrictions(b.notes.restrictions);
          patch.notes = {
            goal: text(b.notes.goal, 300),
            limits: text(b.notes.limits, 500),
            notes: text(b.notes.notes, 2000),
            ...(restrictions.length ? { restrictions } : {}),
          };
        }
        if (typeof b.archived === 'boolean') patch.archived = b.archived;
        // The specialisation plan; null removes it.
        if (b.phases !== undefined) patch.phases = cleanPhases(b.phases);
        // Remembered replacements (the trainer removes one in the client card); an empty list removes them all.
        if (b.swaps !== undefined) {
          const swaps = cleanSwaps(b.swaps);
          patch.swaps = swaps.length ? swaps : undefined;
        }
        // One of the ready-made pictures (src/ui/avatars.tsx); empty for the initial letter.
        if (typeof b.avatar === 'string') {
          if (b.avatar && !/^[a-z-]{1,24}$/.test(b.avatar)) return error('Нет такой аватарки.', 400);
          patch.avatar = b.avatar || undefined;
        }
        const ok = await saveClient(ctx.user!.userId, client, patch);
        if (ok && patch.clientName && patch.clientName !== client.clientName) {
          // Programs carry the client's name (journal header, program lists).
          const programs = (await listAll<ProgramRecord>(programsTable(ctx.user!.userId), 1000)).filter((p) => p.clientId === client.clientId);
          if (programs.length)
            await db.update(
              programsTable(ctx.user!.userId),
              programs.map(({ id, ...record }) => ({ id, record: { ...record, clientName: patch.clientName! } })),
            );
          // The client's own app shows the new name too.
          const uid = client.userId === undefined ? client.clientId : client.userId;
          const own = uid ? await first<Profile>(profileTable(uid)) : undefined;
          if (uid && own && own.role === 'client' && own.name !== patch.clientName) {
            const { id, ...record } = own;
            await db.update(profileTable(uid), [{ id, record: { ...record, name: patch.clientName } }]);
          }
        }
        return ok ? json({ saved: true }) : error('Не удалось сохранить.', 500);
      },
    ],

    'POST /api/invites': [
      requireAuth(),
      async (ctx: Ctx) => {
        const profile = await trainerOnly(ctx);
        if (!profile) return error('Доступ только для тренера.', 403);
        let clientId = text(ctx.body?.clientId, 100);
        let clientName = text(ctx.body?.clientName, 80);
        if (clientId) {
          const client = await findClient(ctx.user!.userId, clientId);
          if (!client) return error('Клиент не найден.', 404);
          if (client.userId || client.userId === undefined) return error('Клиент уже подключён к приложению.', 409);
          clientName = client.clientName;
        } else {
          if (!clientName) return error('Введите имя клиента.', 400);
          const at = nowIso();
          const client: ClientRecord = {
            clientId: 'c-' + randomId(),
            clientName,
            clientEmail: '',
            userId: null,
            connectedAt: at,
            createdAt: at,
            visits: [],
          };
          const [id] = await db.add(clientsTable(ctx.user!.userId), [client]);
          if (!id) return error('Не удалось добавить клиента.', 500);
          clientId = client.clientId;
        }
        let code = '';
        for (let attempt = 0; attempt < 6 && !code; attempt += 1) {
          const candidate = Math.random().toString(36).slice(2, 8).toUpperCase();
          if (candidate.length === 6 && !(await first(inviteTable(candidate)))) code = candidate;
        }
        if (!code) return error('Не удалось создать код. Попробуйте ещё раз.', 500);
        const [id] = await db.add(inviteTable(code), [
          { trainerId: ctx.user!.userId, trainerName: profile.name, clientName, clientId, createdAt: nowIso(), usedBy: null } satisfies InviteRecord,
        ]);
        return id ? json({ code, clientId }) : error('Не удалось сохранить код.', 500);
      },
    ],

    /**
     * The trainer makes a client's sign-in: email + password, confirmed at once, no email sent.
     * The account is created as this client and connected to the trainer; an email already registered is refused.
     */
    'POST /api/client/:clientId/login': [
      requireAuth(),
      async (ctx: Ctx) => {
        const profile = await trainerOnly(ctx);
        if (!profile) return error('Доступ только для тренера.', 403);
        if (!accounts) return error('Создание входа недоступно.', 501);
        const trainerId = ctx.user!.userId;
        const client = await findClient(trainerId, ctx.params.clientId);
        if (!client) return error('Клиент не найден.', 404);
        if (client.userId || client.userId === undefined) return error('Клиент уже подключён к приложению.', 409);
        const email = text(ctx.body?.email, 200).toLowerCase();
        const password = text(ctx.body?.password, 72);
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return error('Проверьте адрес почты.', 400);
        if (password.length < 6) return error('Пароль — не короче 6 символов.', 400);
        const made = await accounts.createUser(email, password);
        let userId = made.userId;
        if (made.exists || !userId) {
          // The owner may take over an existing account only while it holds nothing (e.g. a role picked by mistake).
          const existing = (await isOwner(ctx.user!.email)) ? await accounts.findUser(email) : null;
          if (existing && !(await accountIsEmpty(existing)))
            return error('На этой почте уже есть аккаунт с данными — его пароль знает только владелец. Укажите другую почту.', 409);
          if (!existing)
            return error('Эта почта уже зарегистрирована. Укажите другую — или клиент входит сам и подключается по приглашению.', 409);
          await accounts.setPassword(existing, password);
          userId = existing;
        }
        const connectedAt = nowIso();
        const old = await first<Profile>(profileTable(userId));
        if (old) {
          const { id, ...record } = old;
          await db.update(profileTable(userId), [{ id, record: { ...record, role: 'client', name: client.clientName, email } }]);
        } else await db.add(profileTable(userId), [{ role: 'client', name: client.clientName, email } satisfies Profile]);
        await saveClient(trainerId, client, { userId, clientEmail: email, connectedAt });
        await db.add(coachesTable(userId), [
          { trainerId, trainerName: profile.name, connectedAt, clientId: client.clientId } satisfies CoachRecord,
        ]);
        return json({ email, password }, 201);
      },
    ],

    /**
     * Sign-up by an invite link, no email: the client picks an email and a password, the account is created
     * confirmed, becomes a client and is connected to the trainer who sent the invite. The code works once.
     */
    'POST /api/invite/:code/register': [
      async (ctx: Ctx) => {
        if (!accounts) return error('Регистрация недоступна.', 501);
        const code = text(ctx.params.code, 10).toUpperCase();
        const invite = await first<InviteRecord>(inviteTable(code));
        if (!invite) return error('Приглашение не найдено. Попросите тренера отправить новое.', 404);
        if (invite.usedBy) return error('Это приглашение уже использовано. Войдите по почте и паролю.', 409);
        const email = text(ctx.body?.email, 200).toLowerCase();
        const password = text(ctx.body?.password, 72);
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return error('Проверьте адрес почты.', 400);
        if (password.length < 6) return error('Пароль — не короче 6 символов.', 400);
        const made = await accounts.createUser(email, password);
        if (made.exists || !made.userId)
          return error('Эта почта уже зарегистрирована. Укажите другую — или войдите с ней, если знаете пароль.', 409);
        const userId = made.userId;
        const profile: Profile = { role: 'client', name: text(ctx.body?.name, 60) || invite.clientName || email.split('@')[0], email };
        await db.add(profileTable(userId), [profile]);
        const res = await connectByInvite(userId, profile, code, invite);
        return typeof res === 'string' ? error(res, 409) : json({ registered: true, trainerName: invite.trainerName }, 201);
      },
    ],

    'POST /api/connect': [
      requireAuth(),
      async (ctx: Ctx) => {
        const userId = ctx.user!.userId;
        const profile = await getProfile(userId);
        if (profile?.role !== 'client') return error('Подключение по коду доступно клиенту.', 403);
        const code = text(ctx.body?.code, 10).toUpperCase();
        if (code.length !== 6) return error('Неверный код.', 400);
        const invite = await first<InviteRecord>(inviteTable(code));
        if (!invite) return error('Код не найден.', 404);
        if (invite.usedBy) return error('Этот код уже использован.', 409);
        const res = await connectByInvite(userId, profile, code, invite);
        return typeof res === 'string' ? error(res, 409) : json({ connected: true, trainerName: invite.trainerName });
      },
    ],

    'POST /api/attendance': [
      requireAuth(),
      async (ctx: Ctx) => {
        const userId = ctx.user!.userId;
        const profile = await getProfile(userId);
        const b = ctx.body || {};
        if (typeof b.present !== 'boolean') return error('Некорректная отметка', 400);
        let trainerId: string | undefined;
        let clientId: string | undefined;
        if (profile?.role === 'trainer') {
          trainerId = userId;
          clientId = b.clientId;
        } else if (profile?.role === 'client') {
          const key = (await activeKeysOf(userId)).find((k) => k.trainerId === b.trainerId);
          trainerId = key?.trainerId;
          clientId = key?.clientId;
        }
        if (!trainerId || !clientId) return error('Нет доступа', 403);
        const client = await findClient(trainerId, clientId);
        if (!client) return error('Нет доступа', 403);
        // A check-in made offline arrives later with its own time (up to 12 hours back).
        const nowMs = Date.parse(nowIso());
        const sent = typeof b.at === 'string' ? Date.parse(b.at) : NaN;
        const at = Number.isFinite(sent) && sent <= nowMs + 60000 && sent >= nowMs - 12 * 3600000 ? new Date(Math.min(sent, nowMs)).toISOString() : nowIso();
        const checkedInAt = b.present ? at : null;
        const date = DATE_RE.test(b.localDate || '') ? b.localDate : nowIso().slice(0, 10);
        let visits = b.present ? withVisit(client.visits, date) : client.visits || [];
        // Marked here by mistake: left within 15 minutes without a set recorded during the visit (an old workout
        // opened from the card, a stray tap on «Пришёл») — the visit is taken back. A workout of an earlier day
        // finished now is dated to its own day, so it does not count. A longer visit stays even without records.
        const stayed = client.checkedInAt ? nowMs - Date.parse(client.checkedInAt) : Infinity;
        if (!b.present && stayed < 15 * 60000 && !(await recordedSince(trainerId, clientId, client.checkedInAt!)))
          visits = visits.filter((v) => v !== date);
        const ok = await saveClient(trainerId, client, { checkedInAt, visits });
        return ok ? json({ checkedInAt }) : error('Отметка не сохранена', 500);
      },
    ],

    'POST /api/client/:clientId/review': [
      requireAuth(),
      async (ctx: Ctx) => {
        if (!(await trainerOnly(ctx))) return error('Доступ только для тренера.', 403);
        const client = await findClient(ctx.user!.userId, ctx.params.clientId);
        if (!client) return error('Нет доступа.', 403);
        if (!ctx.body?.sessionId || ctx.body.sessionId !== client.latestSessionId)
          return error('Появилась новая тренировка. Обновите историю.', 409);
        const ok = await saveClient(ctx.user!.userId, client, { needsReview: false });
        return ok ? json({ reviewed: true }) : error('Не удалось отметить просмотр.', 500);
      },
    ],

    'GET /api/client/:clientId/history': [
      requireAuth(),
      async (ctx: Ctx) => {
        if (!(await trainerOnly(ctx))) return error('Доступ только для тренера.', 403);
        const clientId = ctx.params.clientId;
        if (!(await findClient(ctx.user!.userId, clientId))) return error('Этот клиент не подключён к вам.', 403);
        // Started and not finished (up to 14 days back, as far as a workout can be backdated); those left open long
        // ago are recorded first, so the history has them.
        const autoFinished: AutoFinished[] = [];
        const open = await openWorkouts(ctx.user!.userId, clientId, 14 * 86400000, undefined, autoFinished);
        const sessions = (await listAll<SessionRecord>(sessionsTable(clientId), 400))
          .filter((s) => s.trainerId === ctx.user!.userId)
          .sort((a, b) => b.completedAt.localeCompare(a.completedAt));
        return json({ sessions, open, ...(autoFinished.length ? { autoFinished } : {}) });
      },
    ],

    /**
     * A workout recorded by mistake (e.g. the wrong day): gone from history and statistics. The last results
     * behind the weight hints come from the workout before it; the program's next day goes back if it was the latest.
     */
    'POST /api/client/:clientId/sessions/:sessionId/delete': [
      requireAuth(),
      async (ctx: Ctx) => {
        if (!(await trainerOnly(ctx))) return error('Доступ только для тренера.', 403);
        const trainerId = ctx.user!.userId;
        const { clientId, sessionId } = ctx.params;
        if (!(await findClient(trainerId, clientId))) return error('Этот клиент не подключён к вам.', 403);
        const table = sessionsTable(clientId);
        const [session] = await db.get<SessionRecord>(table, [sessionId]);
        if (!session || session.trainerId !== trainerId) return error('Тренировка не найдена.', 404);
        await db.remove(table, [sessionId]);
        // A finished workout pointing at this record no longer takes late entries.
        const draftT = draftTable(clientId, session.programId, session.dayId);
        const draft = await first<DraftRecord & { id: string }>(draftT);
        if (draft?.closed && draft.sessionId === sessionId) {
          const { id: draftId, sessionId: _gone, ...record } = draft;
          await db.update(draftT, [{ id: draftId, record }]);
        }
        const rest = (await listAll<SessionRecord>(table, 400)).sort((a, b) => b.completedAt.localeCompare(a.completedAt));
        for (const e of session.exercises) {
          const resultT = lastResultTable(clientId, e.exerciseId);
          let prev: SessionExercise | undefined;
          const before = rest.find((s) => (prev = s.exercises.find((x) => x.exerciseId === e.exerciseId)));
          if (before && prev)
            await upsertSingle(resultT, { sets: prev.sets, completedAt: before.completedAt, ...(prev.note ? { note: prev.note } : {}) });
          else {
            const rows = (await db.list(resultT, { limit: 10 })).items;
            if (rows.length) await db.remove(resultT, rows.map((r) => r.id));
          }
        }
        const mine = rest.filter((s) => s.trainerId === trainerId);
        const client = await findClient(trainerId, clientId);
        await refreshInsights(trainerId, clientId, {
          latestSessionId: mine[0]?.id,
          latestCompletedAt: mine[0]?.completedAt,
          ...(client?.latestSessionId === sessionId ? { needsReview: false } : {}),
        });
        const [program] = await db.get<ProgramRecord>(programsTable(trainerId), [session.programId]);
        if (program && program.lastCompletedAt === session.completedAt && program.days.some((d) => d.id === session.dayId)) {
          const { id: _drop, ...record } = program as ProgramRecord & { id?: string };
          const last = mine.find((s) => s.programId === session.programId);
          await db.update(programsTable(trainerId), [
            { id: session.programId, record: { ...record, nextDayId: session.dayId, lastCompletedAt: last?.completedAt } },
          ]);
        }
        return json({ deleted: true });
      },
    ],

    'GET /api/my-history': [
      requireAuth(),
      async (ctx: Ctx) => {
        const keys = await activeKeysOf(ctx.user!.userId);
        if (keys.archived) return json({ sessions: [], archived: true });
        const tables = Array.from(new Set([ctx.user!.userId, ...keys.map((k) => k.clientId)]));
        const lists = await Promise.all(tables.map((k) => listAll<SessionRecord>(sessionsTable(k), 400)));
        const sessions = lists.flat().sort((a, b) => b.completedAt.localeCompare(a.completedAt));
        return json({ sessions });
      },
    ],

    'GET /api/body': [
      requireAuth(),
      async (ctx: Ctx) => {
        const access = await bodyKeys(ctx, ctx.query.clientId);
        if (!access) return error('Нет доступа.', 403);
        // A client with several trainers has a copy per trainer; the latest edit of a date wins.
        const byDate = new Map<string, BodyEntry>();
        for (const key of access.keys)
          for (const e of await listAll<BodyEntry>(bodyTable(key), 2000)) {
            const cur = byDate.get(e.date);
            if (!cur || e.updatedAt > cur.updatedAt) byDate.set(e.date, e);
          }
        const entries = [...byDate.values()]
          .filter((e) => (Object.keys(BODY_FIELDS) as BodyField[]).some((f) => typeof e[f] === 'number'))
          .map(({ id: _id, ...e }: BodyEntry & { id?: string }) => e)
          .sort((a, b) => a.date.localeCompare(b.date));
        let profile: BodyProfile | null = null;
        for (const key of access.keys) {
          const p = await first<BodyProfile>(bodyProfileTable(key));
          if (p && (!profile || (p.updatedAt || '') > (profile.updatedAt || ''))) profile = p;
        }
        if (profile) {
          const { id: _id, ...rest } = profile as BodyProfile & { id?: string };
          profile = rest;
        }
        return json({ profile, entries });
      },
    ],

    'POST /api/body': [
      requireAuth(),
      async (ctx: Ctx) => {
        const b = ctx.body || {};
        const access = await bodyKeys(ctx, b.clientId);
        if (!access) return error('Нет доступа.', 403);
        if (!DATE_RE.test(b.date || '')) return error('Укажите дату.', 400);
        const patch: Partial<Record<BodyField, number | null>> = {};
        for (const f of Object.keys(BODY_FIELDS) as BodyField[]) {
          if (b[f] === undefined) continue;
          const v = bodyNumber(b[f], BODY_FIELDS[f]);
          if (v === undefined)
            return error('Проверьте значения: вес 20–400 кг, талия 40–250, шея 20–70, бёдра 50–250 см, шаги до 100 000, калории до 15 000.', 400);
          patch[f] = (f === 'steps' || f === 'kcal') && v !== null ? Math.round(v) : v;
        }
        const entry = await writeBody(access.keys, b.date, patch, access.role);
        if (!entry) return error('Не удалось сохранить.', 500);
        return json({ entry });
      },
    ],

    // Whether there is a key for «Команды» (never the key itself: only its hash is kept).
    'GET /api/health-key': [
      requireAuth(),
      async (ctx: Ctx) => {
        const who = await healthOwner(ctx, ctx.query?.clientId);
        if (!who) return error('Нет доступа.', 403);
        const current = await first<{ hash: string; createdAt: string }>(healthKeyOfTable(who.owner));
        return json({ active: !!current?.hash, createdAt: current?.hash ? current.createdAt : null });
      },
    ],
    // A new key (the old one stops working); shown once.
    'POST /api/health-key': [
      requireAuth(),
      async (ctx: Ctx) => {
        const who = await healthOwner(ctx, ctx.body?.clientId);
        if (!who) return error('Нет доступа.', 403);
        const pointer = healthKeyOfTable(who.owner);
        const old = await first<{ hash: string }>(pointer);
        if (old?.hash) await db.remove(HEALTH_KEYS, [old.hash]);
        if (ctx.body?.revoke) {
          await upsertSingle(pointer, { hash: '', createdAt: nowIso() });
          return json({ active: false });
        }
        const raw = new Uint8Array(24);
        crypto.getRandomValues(raw);
        const key = Array.from(raw, (b) => b.toString(16).padStart(2, '0')).join('');
        const hash = await sha256(key);
        const createdAt = nowIso();
        const record: HealthKey = { ...who.key, timeZone: validZone(ctx.body?.timeZone), createdAt };
        const [id] = await db.add(HEALTH_KEYS, [record], [hash]);
        if (!id) return error('Не удалось создать ключ.', 500);
        await upsertSingle(pointer, { hash, createdAt });
        return json({ key, active: true, createdAt });
      },
    ],
    // From the shortcut, no sign-in: the key decides whose measurements. Steps of today (or `date`), the latest weight.
    'POST /api/health': [
      async (ctx: Ctx) => {
        // Field names as typed in «Команды»: the iPhone may capitalize them (Key), or they may be in Russian.
        const raw = (ctx.body && typeof ctx.body === 'object' ? ctx.body : {}) as Record<string, unknown>;
        const named: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(raw)) named[k.trim().toLowerCase()] = v;
        const field = (...names: string[]) => names.map((n) => named[n]).find((v) => v !== undefined && v !== null && v !== '');
        const keyLike = Object.values(raw).find((v) => typeof v === 'string' && /^[0-9a-f]{48}$/i.test(v.trim()));
        const b = { key: field('key', 'ключ') ?? keyLike, steps: field('steps', 'шаги'), weight: field('weight', 'вес'), date: field('date', 'дата') } as Record<string, any>;
        const key = text(b.key, 100).toLowerCase();
        if (!/^[0-9a-f]{48}$/.test(key)) return error('Неверный ключ. Создайте новый в «Замерах».', 403);
        const [record] = await db.get<HealthKey>(HEALTH_KEYS, [await sha256(key)]);
        if (!record) return error('Ключ отключён. Создайте новый в «Замерах».', 403);
        let keys: string[];
        let role: Role;
        if (record.trainerId && record.clientId) {
          const client = await findClient(record.trainerId, record.clientId);
          if (!client) return error('Клиент не найден.', 403);
          if (client.archived) return error('Профиль в архиве у тренера — шаги и вес не записываются.', 403);
          keys = [record.clientId];
          role = 'trainer';
        } else if (record.userId) {
          const active = await activeKeysOf(record.userId);
          if (active.archived) return error('Профиль в архиве у тренера — шаги и вес не записываются.', 403);
          const own = active.map((k) => k.clientId);
          keys = own.length ? Array.from(new Set(own)) : [record.userId];
          role = 'client';
        } else return error('Ключ отключён.', 403);
        const date = DATE_RE.test(b.date || '') ? b.date : dateIn(record.timeZone);
        const patch: Partial<Record<BodyField, number | null>> = {};
        const steps = Math.round(looseNumber(b.steps));
        if (Number.isFinite(steps) && steps > 0 && steps <= BODY_FIELDS.steps[1]) patch.steps = steps;
        const weight = Math.round(looseNumber(b.weight) * 10) / 10;
        if (Number.isFinite(weight) && weight >= BODY_FIELDS.weight[0] && weight <= BODY_FIELDS.weight[1]) patch.weight = weight;
        if (!Object.keys(patch).length) {
          const unnamed = b.steps === undefined && b.weight === undefined;
          return json({
            saved: false,
            date,
            message: unnamed
              ? 'Ключ принят, но нет полей steps и weight. Проверьте названия полей в «Получить содержимое URL».'
              : 'Нет шагов и веса за сегодня — ничего не записано.',
          });
        }
        const entry = await writeBody(keys, date, patch, role, true);
        if (!entry) return error('Не удалось сохранить.', 500);
        const said = [patch.steps !== undefined ? 'шаги ' + patch.steps : '', patch.weight !== undefined ? 'вес ' + String(patch.weight).replace('.', ',') + ' кг' : '']
          .filter(Boolean)
          .join(', ');
        return json({ saved: true, date, steps: patch.steps ?? null, weight: patch.weight ?? null, message: 'Записано в «Замеры»: ' + said + '.' });
      },
    ],

    'POST /api/body/profile': [
      requireAuth(),
      async (ctx: Ctx) => {
        const b = ctx.body || {};
        const access = await bodyKeys(ctx, b.clientId);
        if (!access) return error('Нет доступа.', 403);
        const year = Number(nowIso().slice(0, 4));
        const heightCm = bodyNumber(b.heightCm, [100, 250]);
        const birthYear = Number(b.birthYear);
        if ((b.sex !== 'm' && b.sex !== 'f') || !heightCm || !Number.isInteger(birthYear) || birthYear < year - 100 || birthYear > year - 10 || !ACTIVITY.includes(b.activity))
          return error('Укажите пол, рост 100–250 см, год рождения и активность.', 400);
        const profile: BodyProfile = { sex: b.sex, heightCm, birthYear, activity: b.activity, updatedAt: nowIso() };
        for (const key of access.keys) await upsertSingle(bodyProfileTable(key), profile);
        return json({ profile });
      },
    ],

    // The trainer assigns the ration built in the client's card: the client sees it in «Рацион», marked «от тренера».
    'POST /api/client/:clientId/ration': [
      requireAuth(),
      async (ctx: Ctx) => {
        const trainer = await trainerOnly(ctx);
        if (!trainer) return error('Доступ только для тренера.', 403);
        const clientId = ctx.params.clientId;
        if (!(await findClient(ctx.user!.userId, clientId))) return error('Клиент не найден.', 404);
        const plan = cleanRation(ctx.body?.plan);
        if (!plan) return error('Рацион не подошёл — соберите его заново.', 400);
        const ration: RationRecord = { plan, assignedAt: nowIso(), trainerName: trainer.name };
        await upsertSingle(rationTable(clientId), ration);
        return json({ ration });
      },
    ],
    // The assigned ration: the trainer's client, or the client's own (the latest of her trainers').
    'GET /api/ration': [
      requireAuth(),
      async (ctx: Ctx) => {
        const access = await bodyKeys(ctx, ctx.query.clientId);
        if (!access) return error('Нет доступа.', 403);
        let ration: RationRecord | null = null;
        for (const key of access.keys) {
          const r = await first<RationRecord>(rationTable(key));
          if (r?.plan && (!ration || r.assignedAt > ration.assignedAt)) ration = { plan: r.plan, assignedAt: r.assignedAt, trainerName: r.trainerName };
        }
        return json({ ration });
      },
    ],

    'GET /api/exercises': [
      requireAuth(),
      async (ctx: Ctx) => {
        const profile = await getProfile(ctx.user!.userId);
        if (!profile) return error('Сначала создайте профиль.', 400);
        if (profile.role !== 'trainer') {
          // The drawings her trainers picked (the first one's when two picked for the same exercise).
          const art: Record<string, string> = {};
          for (const k of [...(await activeKeysOf(ctx.user!.userId))].reverse()) Object.assign(art, await artOf(k.trainerId));
          return json({ exercises: catalog.map((e) => withArt(e, art)) });
        }
        const art = await artOf(ctx.user!.userId);
        return json({ exercises: [...catalog, ...(await customExercises(ctx.user!.userId))].map((e) => withArt(e, art)) });
      },
    ],

    /**
     * The drawing of an exercise (its icon and the movement) for this trainer and the trainer's clients: one of the
     * catalog's drawings; empty or the exercise's own — back to its own (an own exercise: picked by its group).
     */
    'POST /api/exercises/:id/art': [
      requireAuth(),
      async (ctx: Ctx) => {
        if (!(await trainerOnly(ctx))) return error('Доступ только для тренера.', 403);
        const trainerId = ctx.user!.userId;
        const id = ctx.params.id;
        if (!(await knownExercises(trainerId)(id))) return error('Упражнение не найдено.', 404);
        const art = typeof ctx.body?.art === 'string' ? ctx.body.art : '';
        if (art && !catalog.some((c) => c.id === art)) return error('Нет такого рисунка.', 400);
        const { [id]: _old, ...rest } = await artOf(trainerId);
        const map = art && art !== id ? { ...rest, [id]: art } : rest;
        await upsertSingle(exerciseArtTable(trainerId), { map });
        return json({ exerciseId: id, art: map[id] || null });
      },
    ],

    'POST /api/exercises': [
      requireAuth(),
      async (ctx: Ctx) => {
        if (!(await trainerOnly(ctx))) return error('Доступ только для тренера.', 403);
        const name = text(ctx.body?.name, 100);
        if (!name) return error('Введите название упражнения.', 400);
        const record = exerciseRecord(ctx.body, name);
        const [id] = await db.add(customExercisesTable(ctx.user!.userId), [record]);
        return id
          ? json({ exercise: { id: 'custom:' + id, ...record, custom: true } }, 201)
          : error('Не удалось добавить упражнение.', 500);
      },
    ],

    'POST /api/exercises/:id': [
      requireAuth(),
      async (ctx: Ctx) => {
        if (!(await trainerOnly(ctx))) return error('Доступ только для тренера.', 403);
        const id = ctx.params.id.replace(/^custom:/, '');
        const table = customExercisesTable(ctx.user!.userId);
        const [current] = await db.get<Omit<Exercise, 'id'>>(table, [id]);
        if (!current) return error('Упражнение не найдено.', 404);
        const name = text(ctx.body?.name, 100);
        if (!name) return error('Введите название упражнения.', 400);
        const record = exerciseRecord(ctx.body, name);
        const [ok] = await db.update(table, [{ id, record }]);
        return ok
          ? json({ exercise: { id: 'custom:' + id, ...record, custom: true } })
          : error('Не удалось сохранить упражнение.', 500);
      },
    ],

    'GET /api/programs': [
      requireAuth(),
      async (ctx: Ctx) => {
        if (!(await trainerOnly(ctx))) return error('Доступ только для тренера.', 403);
        // Newest first; for the same moment the one added later (rows come in the order they were added).
        const programs = (await listAll<ProgramRecord>(programsTable(ctx.user!.userId)))
          .map((p, i) => ({ p, i }))
          .filter(({ p }) => !p.free)
          .sort((a, b) => b.p.createdAt.localeCompare(a.p.createdAt) || b.i - a.i)
          .map(({ p }) => p);
        return json({ programs });
      },
    ],

    'POST /api/programs': [
      requireAuth(),
      async (ctx: Ctx) => {
        const profile = await trainerOnly(ctx);
        if (!profile) return error('Доступ только для тренера.', 403);
        const clientId = text(ctx.body?.clientId, 100);
        const name = text(ctx.body?.name, 100);
        if (!clientId || !name) return error('Укажите клиента и название программы.', 400);
        const client = await findClient(ctx.user!.userId, clientId);
        if (!client) return error('Клиент не найден.', 404);
        const days = await cleanDays(ctx.user!.userId, ctx.body?.days);
        if (typeof days === 'string') return error(days, 400);
        const at = nowIso();
        const perWeek = perWeekOf(ctx.body?.perWeek, days.length);
        const targets = cleanTargets(ctx.body?.targets);
        const focus = cleanFocus(ctx.body?.focus);
        const record: ProgramRecord = {
          trainerId: ctx.user!.userId,
          trainerName: profile.name,
          clientId,
          clientName: client.clientName,
          name,
          days,
          createdAt: at,
          updatedAt: at,
          ...(perWeek ? { perWeek } : {}),
          ...(Object.keys(targets).length ? { targets } : {}),
          ...(focus ? { focus } : {}),
        };
        const [programId] = await db.add(programsTable(ctx.user!.userId), [record]);
        if (!programId) return error('Не удалось сохранить программу.', 500);
        const [assignmentId] = await db.add(assignmentsTable(clientId), [
          { trainerId: ctx.user!.userId, trainerName: profile.name, programId, programName: name, assignedAt: at } satisfies AssignmentRecord,
        ]);
        if (!assignmentId) return error('Программа сохранена, но не назначена клиенту.', 500);
        return json({ program: { id: programId, ...record } }, 201);
      },
    ],

    'POST /api/programs/:programId': [
      requireAuth(),
      async (ctx: Ctx) => {
        if (!(await trainerOnly(ctx))) return error('Доступ только для тренера.', 403);
        const trainerId = ctx.user!.userId;
        const programId = ctx.params.programId;
        const [program] = await db.get<ProgramRecord>(programsTable(trainerId), [programId]);
        if (!program || program.trainerId !== trainerId) return error('Программа не найдена.', 404);
        const name = text(ctx.body?.name, 100);
        if (!name) return error('Введите название программы.', 400);
        const sent = await cleanDays(trainerId, ctx.body?.days);
        if (typeof sent === 'string') return error(sent, 400);
        // The editor was opened on an older version (changed meanwhile in the gym journal or on another phone):
        // its edits go on top of the program as it is now, so nothing done there is undone.
        let days = sent;
        let merged = false;
        const base = ctx.body?.base;
        const version = program.updatedAt || program.createdAt;
        if (base && typeof base.updatedAt === 'string' && base.updatedAt !== version && Array.isArray(base.days)) {
          const baseDays = await cleanDays(trainerId, base.days);
          if (typeof baseDays !== 'string') {
            const log = (program.swapLog || []).filter((x) => x.at > base.updatedAt);
            const result = await cleanDays(trainerId, mergeProgramDays(baseDays, sent, program.days, log));
            if (typeof result !== 'string') {
              merged = JSON.stringify(result) !== JSON.stringify(sent);
              days = result;
            }
          }
        }
        let nextDayId = days.some((d) => d.id === program.nextDayId) ? program.nextDayId : days[0].id;
        // The next workout wrapped round to the first day after the last one was done; a workout added
        // right after that last day comes next instead (e.g. a program built one day at a time).
        const lastIdx = days.findIndex((d) => d.id === program.days[program.days.length - 1]?.id);
        const after = lastIdx >= 0 ? days[lastIdx + 1] : undefined;
        if (program.lastCompletedAt && program.nextDayId === program.days[0]?.id && after && !program.days.some((d) => d.id === after.id))
          nextDayId = after.id;
        const { id: _drop, perWeek: oldPerWeek, targets: oldTargets, focus: oldFocus, ...kept } = program as ProgramRecord & { id?: string };
        // Sent by the editor; a request without them keeps what there was.
        const given = (k: string) => !!ctx.body && typeof ctx.body === 'object' && k in ctx.body;
        const perWeek = perWeekOf(given('perWeek') ? ctx.body.perWeek : oldPerWeek, days.length);
        const targets = cleanTargets(given('targets') ? ctx.body.targets : oldTargets);
        const focus = cleanFocus(given('focus') ? ctx.body.focus : oldFocus);
        const rest: Omit<ProgramRecord, 'name' | 'days' | 'nextDayId'> = {
          ...kept,
          ...(perWeek ? { perWeek } : {}),
          ...(Object.keys(targets).length ? { targets } : {}),
          ...(focus ? { focus } : {}),
        };
        const [ok] = await db.update(programsTable(trainerId), [
          { id: programId, record: { ...rest, name, days, nextDayId, updatedAt: nowIso() } },
        ]);
        if (!ok) return error('Не удалось сохранить программу.', 500);
        const assignment = (await listAll<AssignmentRecord>(assignmentsTable(program.clientId))).find(
          (a) => a.programId === programId,
        );
        if (assignment && assignment.programName !== name) {
          const { id, ...record } = assignment;
          await db.update(assignmentsTable(program.clientId), [{ id, record: { ...record, programName: name } }]);
        }
        return json({ program: { id: programId, ...rest, name, days, nextDayId }, merged });
      },
    ],

    /**
     * Keeps the listed exercises of a day in the given order (a subset removes the rest) and
     * applies the same to the client's open workout, so the gym journal carries on without a conflict.
     */
    'POST /api/programs/:programId/days/:dayId/exercises': [
      requireAuth(),
      async (ctx: Ctx) => {
        if (!(await trainerOnly(ctx))) return error('Доступ только для тренера.', 403);
        const trainerId = ctx.user!.userId;
        const { programId, dayId } = ctx.params;
        const [program] = await db.get<ProgramRecord>(programsTable(trainerId), [programId]);
        if (!program || program.trainerId !== trainerId) return error('Программа не найдена.', 404);
        const day = program.days.find((d) => d.id === dayId);
        if (!day) return error('Тренировка не найдена.', 404);
        const ids: string[] = Array.isArray(ctx.body?.exerciseIds) ? ctx.body.exerciseIds.map(String) : [];
        if (!ids.length) return error('В тренировке должно остаться хотя бы одно упражнение.', 400);
        // Exercises added in the gym can join the program here, with the targets they were done with.
        const findKnown = knownExercises(trainerId);
        const added = new Map<string, ProgramExercise>();
        for (const x of Array.isArray(ctx.body?.added) ? ctx.body.added.slice(0, 20) : []) {
          const known = await findKnown(String(x?.exerciseId));
          const extra = cleanExtra(x);
          const sets = Math.round(Number(x?.sets));
          if (!known || !extra || !(sets >= 1 && sets <= 10)) return error('Проверьте подходы и повторы.', 400);
          added.set(known.id, toProgramExercise({ ...x, ...extra, sets }, known));
        }
        if (new Set(ids).size !== ids.length || ids.some((id) => !day.exercises.some((e) => e.exerciseId === id) && !added.has(id)))
          return error('Упражнения не совпадают с программой. Обновите журнал.', 400);
        if (ids.length > 30) return error('Не больше 30 упражнений в тренировке.', 400);
        // Saved whatever the open workout is doing (the other phone may have ticked a set a moment ago);
        // the open workout is rewritten safely below.
        const draftT = draftTable(program.clientId, programId, dayId);
        const draft = await first<DraftRecord & { id: string }>(draftT);
        // Saved meanwhile on the other phone (this journal had not seen it yet).
        const changedElsewhere = !!draft && !draft.closed && (draft.revision || null) !== (ctx.body?.baseRevision || null);
        const exercises = ids.map((id) => day.exercises.find((e) => e.exerciseId === id) || added.get(id)!);
        const days = program.days.map((d) => (d.id === dayId ? { ...d, exercises } : d));
        const { id: _drop, ...rest } = program as ProgramRecord & { id?: string };
        const at = nowIso();
        const [ok] = await db.update(programsTable(trainerId), [{ id: programId, record: { ...rest, days, updatedAt: at } }]);
        if (!ok) return error('Не удалось сохранить программу.', 500);
        const slot = (e: SessionExercise) => e.replaces || e.exerciseId;
        const order: string[] = Array.isArray(ctx.body?.order) ? ctx.body.order.map(String) : [];
        const rank = (e: SessionExercise) => {
          const i = order.indexOf(e.exerciseId);
          if (i >= 0) return i;
          const j = ids.indexOf(slot(e));
          return order.length + (j >= 0 ? j : ids.length);
        };
        // Planned entries still in the program stay, added ones that joined it lose their "extra" mark,
        // other added ones stay added; the journal's own order is kept when sent.
        const revision = await rewriteDraft(draftT, draft, (list) =>
          list
            .flatMap((e): SessionExercise[] => {
              if (e.extra || ids.includes(slot(e))) return [e];
              // Taken out of the program while the other phone had just ticked a set of it: it stays in today's
              // workout, for today only (sets ticked on this phone were confirmed to go).
              if (!changedElsewhere || !e.sets.some((x) => x.reps > 0)) return [];
              const was = day.exercises.find((p) => p.exerciseId === slot(e));
              const { replaces: _r, ...plain } = e;
              return was ? [{ ...plain, extra: { repMin: was.repMin, repMax: was.repMax, targetRir: was.targetRir, once: true } }] : [];
            })
            .map(({ extra, ...e }) => (extra && !added.has(e.exerciseId) ? { ...e, extra } : e))
            .sort((a, b) => rank(a) - rank(b)),
          at,
        );
        return json({ saved: true, revision });
      },
    ],

    /**
     * One exercise of a day, from the gym journal: new sets / rep range / reserve, and/or another exercise in its place
     * for good (targets kept). `everywhere`: the replacement goes to every workout of the program that has the exercise
     * (each keeps its own sets and reps) and is remembered for the client — what the app picks for her later («По
     * объёму», templates, «Обновить упражнения») has the new exercise instead. Open workouts take it as planned.
     */
    'POST /api/programs/:programId/days/:dayId/exercise': [
      requireAuth(),
      async (ctx: Ctx) => {
        if (!(await trainerOnly(ctx))) return error('Доступ только для тренера.', 403);
        const trainerId = ctx.user!.userId;
        const { programId, dayId } = ctx.params;
        const b = ctx.body || {};
        const [program] = await db.get<ProgramRecord>(programsTable(trainerId), [programId]);
        if (!program || program.trainerId !== trainerId) return error('Программа не найдена.', 404);
        const day = program.days.find((d) => d.id === dayId);
        const current = day?.exercises.find((e) => e.exerciseId === String(b.exerciseId));
        if (!day || !current) return error('Упражнение не найдено в программе. Обновите журнал.', 404);
        let next: ProgramExercise = { ...current };
        if (b.sets !== undefined || b.repMin !== undefined || b.repMax !== undefined || b.targetRir !== undefined) {
          const sets = Math.round(Number(b.sets ?? current.sets));
          const targets = cleanExtra({ repMin: b.repMin ?? current.repMin, repMax: b.repMax ?? current.repMax, targetRir: b.targetRir ?? current.targetRir });
          if (!targets || !(sets >= 1 && sets <= 10)) return error('Подходы 1–10, повторы от 1 до 100 (от меньшего к большему), RIR 0–6.', 400);
          next = { ...next, sets, ...targets };
        }
        const replaceWith = b.replaceWith ? String(b.replaceWith) : '';
        let known: Exercise | undefined;
        if (replaceWith && replaceWith !== current.exerciseId) {
          if (day.exercises.some((e) => e.exerciseId === replaceWith)) return error('Это упражнение уже есть в тренировке.', 409);
          known = await knownExercises(trainerId)(replaceWith);
          if (!known) return error('Упражнение не найдено.', 404);
          const { sets, repMin, repMax, targetRir } = next;
          next = toProgramExercise({ sets, repMin, repMax, targetRir }, known);
        }
        const from = current.exerciseId;
        const swapped = next.exerciseId !== from;
        // Saved in the program whatever the open workout is doing: the other phone may have ticked a set a moment
        // ago (live recording). The open workout is rewritten safely below (it retries on a save in between).
        const draftT = draftTable(program.clientId, programId, dayId);
        const draft = await first<DraftRecord & { id: string }>(draftT);
        // The program's other workouts with the same exercise; not one that has the new exercise already, in the
        // program or in its workout open now (never twice in a workout).
        const others = swapped && b.everywhere ? program.days.filter((d) => d.id !== dayId && d.exercises.some((e) => e.exerciseId === from)) : [];
        const otherDrafts = await Promise.all(others.map((d) => first<DraftRecord & { id: string }>(draftTable(program.clientId, programId, d.id))));
        const isOpen = (x?: DraftRecord) => !!x && !x.closed;
        const also = others.filter(
          (d, i) =>
            !d.exercises.some((e) => e.exerciseId === next.exerciseId) &&
            !(isOpen(otherDrafts[i]) && otherDrafts[i]!.exercises.some((e) => e.exerciseId === next.exerciseId)),
        );
        const days = program.days.map((d) => {
          if (d.id === dayId) return { ...d, exercises: d.exercises.map((e) => (e.exerciseId === from ? next : e)) };
          if (!also.includes(d)) return d;
          return {
            ...d,
            exercises: d.exercises.map((e) =>
              e.exerciseId === from ? toProgramExercise({ sets: e.sets, repMin: e.repMin, repMax: e.repMax, targetRir: e.targetRir }, known!) : e,
            ),
          };
        });
        const { id: _drop, ...rest } = program as ProgramRecord & { id?: string };
        const at = nowIso();
        const swapLog = swapped
          ? [...(program.swapLog || []), ...[day, ...also].map((d) => ({ dayId: d.id, from, to: next.exerciseId, at }))].slice(-40)
          : program.swapLog;
        const [ok] = await db.update(programsTable(trainerId), [
          { id: programId, record: { ...rest, days, updatedAt: at, ...(swapLog ? { swapLog } : {}) } },
        ]);
        if (!ok) return error('Не удалось сохранить программу.', 500);
        const revision = swapped ? await rewriteDraft(draftT, draft, (list) => takeSwap(list, from, next), at) : draft?.revision || null;
        for (const [i, d] of others.entries())
          if (also.includes(d) && isOpen(otherDrafts[i]))
            await rewriteDraft(draftTable(program.clientId, programId, d.id), otherDrafts[i], (list) => takeSwap(list, from, next), at);
        if (swapped && b.everywhere) {
          const client = await findClient(trainerId, program.clientId);
          if (client)
            await saveClient(trainerId, client, {
              swaps: withSwap(client.swaps, { from, to: next.exerciseId, fromName: current.exerciseName, toName: next.exerciseName }),
            });
        }
        return json({ saved: true, revision, exercise: next, ...(also.length ? { also: also.map((d) => d.name) } : {}) });
      },
    ],

    /** The client's hidden program for a workout made up in the gym; created on first use. */
    'POST /api/free/:clientId': [
      requireAuth(),
      async (ctx: Ctx) => {
        const profile = await trainerOnly(ctx);
        if (!profile) return error('Доступ только для тренера.', 403);
        const trainerId = ctx.user!.userId;
        const client = await findClient(trainerId, ctx.params.clientId);
        if (!client) return error('Клиент не найден.', 404);
        const free = await freeProgramOf(trainerId, profile.name, client);
        if (!free) return error('Не удалось начать тренировку.', 500);
        return json({ trainerId, programId: free.id, dayId: 'free' }, free.created ? 201 : 200);
      },
    ],

    /**
     * Is the model connected: one short real request (the whole way — key, model, schema), at most once in 10 minutes
     * for everyone; between them the last answer. No sign-in: it says only whether it works (checked after a deploy).
     */
    'GET /api/ai/status': [
      async () => {
        const statusT = 'ai-status';
        const today = nowIso().slice(0, 10);
        // A new prompt (a deploy that changed it) is checked at once.
        const prompt = aiSystem(catalog, today) + aiEditSystem({ client: [], own: [], common: [] }, []);
        const sig = String([...prompt].reduce((h, c) => (h * 31 + c.charCodeAt(0)) | 0, 0));
        const last = await first<{ at: string; sig?: string; result: Record<string, unknown> }>(statusT);
        if (last && last.sig === sig && Date.now() - Date.parse(last.at) < 10 * 60000)
          return json({ ...last.result, checkedAt: last.at, cached: true });
        let result: Record<string, unknown>;
        if (!ai) result = { connected: false };
        else
          try {
            const cases = await aiSelfCheck(ai, catalog, today);
            const key = cases.find((c) => c.name === 'ошибка' && /no OPENROUTER_API_KEY/.test(c.got));
            result = key ? { connected: false } : { connected: true, ok: cases.every((c) => c.ok), cases };
          } catch (e) {
            result = { connected: true, ok: false, error: String((e as Error).message).slice(0, 200) };
          }
        const at = nowIso();
        await upsertSingle(statusT, { at, sig, result });
        return json({ ...result, checkedAt: at });
      },
    ],

    /**
     * A workout told in free words or a photo of notes → days of exercises (backend/aiWorkout.ts). The key of the
     * model is the server's; a trainer has AI_DAILY_LIMIT requests a day.
     */
    'POST /api/ai/workout': [
      requireAuth(),
      async (ctx: Ctx) => {
        if (!(await trainerOnly(ctx))) return error('Доступ только для тренера.', 403);
        if (!ai) return error(AI_NOT_CONNECTED, 503);
        const trainerId = ctx.user!.userId;
        const b = ctx.body || {};
        const said = text(b.text, 8000);
        const image = typeof b.image === 'string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(b.image) && b.image.length < 6_000_000 ? b.image : '';
        if (!said && !image) return error('Напишите, надиктуйте или приложите фото.', 400);
        const today = DATE_RE.test(String(b.today || '')) ? String(b.today) : nowIso().slice(0, 10);
        const turn = await aiTurn(trainerId, today);
        if (typeof turn === 'string') return error(turn, 429);
        const client = b.clientId ? await findClient(trainerId, String(b.clientId)) : undefined;
        const base = await aiBaseOf(trainerId, client?.clientId);
        const content: AiContent = [
          { type: 'text', text: said ? 'Текст тренера:\n' + said : 'Тренировка на фото — прочитай её.' },
          ...(image ? [{ type: 'image_url' as const, image_url: { url: image } }] : []),
        ];
        let raw: string;
        try {
          raw = await ai({ system: aiSystem(base, today), content, schema: AI_SCHEMA as unknown as Record<string, unknown> });
        } catch (e) {
          return aiFailed(e);
        }
        const workout = cleanAiWorkout(raw, aiKnown(base));
        if (!workout) return error('Нейросеть не нашла упражнений. Попробуйте сказать иначе.', 422);
        return json({ workout, left: turn.left });
      },
    ],

    /**
     * A program changed by words («первые 4 упражнения по 3 подхода, остальные по 1»): the model returns the whole
     * program changed; nothing is saved here — the trainer sees the changes and saves them (POST /api/programs/:id).
     * `days` — the version on screen (a change after a change), else the program as saved.
     */
    'POST /api/ai/program': [
      requireAuth(),
      async (ctx: Ctx) => {
        if (!(await trainerOnly(ctx))) return error('Доступ только для тренера.', 403);
        if (!ai) return error(AI_NOT_CONNECTED, 503);
        const trainerId = ctx.user!.userId;
        const b = ctx.body || {};
        const [program] = await db.get<ProgramRecord>(programsTable(trainerId), [String(b.programId || '')]);
        if (!program || program.trainerId !== trainerId || program.free) return error('Программа не найдена.', 404);
        const said = text(b.text, 4000);
        if (!said) return error('Скажите или напишите, что изменить.', 400);
        const today = DATE_RE.test(String(b.today || '')) ? String(b.today) : nowIso().slice(0, 10);
        const turn = await aiTurn(trainerId, today);
        if (typeof turn === 'string') return error(turn, 429);
        const base = await aiBaseOf(trainerId, program.clientId);
        const known = aiKnown(base);
        const shown = Array.isArray(b.days) ? (b.days as ProgramDay[]).slice(0, 14) : program.days;
        const days = shown
          .filter((d) => d && typeof d.id === 'string' && Array.isArray(d.exercises))
          .map((d) => ({
            id: d.id,
            name: text(d.name, 80),
            exercises: d.exercises.slice(0, 30).map((e) => ({
              exerciseId: String(e.exerciseId),
              exerciseName: text(e.exerciseName, 100),
              sets: Number(e.sets) || 3,
              repMin: Number(e.repMin) || 8,
              repMax: Number(e.repMax) || 12,
              targetRir: Number.isFinite(Number(e.targetRir)) ? Number(e.targetRir) : 2,
            })),
          }));
        if (!days.length) return error('В программе нет тренировок.', 400);
        let raw: string;
        try {
          raw = await ai({
            system: aiEditSystem(base, days, program.perWeek),
            content: [{ type: 'text', text: 'Что изменить:\n' + said }],
            schema: AI_EDIT_SCHEMA as unknown as Record<string, unknown>,
          });
        } catch (e) {
          return aiFailed(e);
        }
        const edit = cleanAiEdit(raw, known, days);
        if (!edit) return error('Нейросеть не поняла правку. Попробуйте сказать иначе.', 422);
        return json({ edit, left: turn.left });
      },
    ],

    /**
     * Workouts written as text (src/workoutText.ts): recorded into history with their dates — into a program day
     * (a workout just assembled from text), or into the client's hidden program of free workouts (notes from the
     * phone). The weight hints of the journal come from the latest of them. The same workout sent again is skipped.
     */
    'POST /api/client/:clientId/import': [
      requireAuth(),
      async (ctx: Ctx) => {
        const profile = await trainerOnly(ctx);
        if (!profile) return error('Доступ только для тренера.', 403);
        const trainerId = ctx.user!.userId;
        const client = await findClient(trainerId, ctx.params.clientId);
        if (!client) return error('Клиент не найден.', 404);
        const b = ctx.body || {};
        const list: any[] = Array.isArray(b.workouts) ? b.workouts : [];
        if (!list.length || list.length > 60) return error('Нет тренировок для записи (не больше 60 за раз).', 400);
        let program: ProgramRecord & { id?: string };
        let programId: string;
        let dayId: string;
        if (b.programId) {
          programId = String(b.programId);
          dayId = String(b.dayId || '');
          const [found] = await db.get<ProgramRecord>(programsTable(trainerId), [programId]);
          if (!found || found.trainerId !== trainerId || found.clientId !== client.clientId) return error('Программа не найдена.', 404);
          if (!found.days.some((d) => d.id === dayId)) return error('Тренировка не найдена.', 404);
          program = found;
        } else {
          const free = await freeProgramOf(trainerId, profile.name, client);
          if (!free) return error('Не удалось записать.', 500);
          program = free.program;
          programId = free.id;
          dayId = 'free';
        }
        const findKnown = knownExercises(trainerId);
        const nowMs = new Date(nowIso()).getTime();
        const clean: Array<{ completedAt: string; dayName: string; exercises: SessionExercise[] }> = [];
        for (const w of list) {
          const at = Date.parse(String(w?.completedAt || ''));
          if (!Number.isFinite(at) || at > nowMs + 60000 || at < nowMs - 5 * 366 * 86400000) return error('Проверьте даты тренировок.', 400);
          const exercises: SessionExercise[] = [];
          for (const x of Array.isArray(w?.exercises) ? w.exercises.slice(0, 30) : []) {
            const known = await findKnown(String(x?.exerciseId));
            if (!known) return error('Упражнение не найдено: ' + text(x?.exerciseName, 100), 400);
            const sets = Array.isArray(x?.sets) ? x.sets : [];
            if (sets.length > 10 || !sets.every(validSet)) return error('Проверьте вес и повторы: ' + known.name, 400);
            const done = sets.map(cleanSet).filter((s: SetEntry) => s.reps > 0);
            if (!done.length || exercises.some((e) => e.exerciseId === known.id)) continue;
            const extra = program.free ? cleanExtra(x) : null;
            const note = text(x?.note, 200);
            exercises.push({
              exerciseId: known.id,
              exerciseName: known.name,
              ...(extra ? { extra } : {}),
              ...(note ? { note } : {}),
              ...(known.muscles?.length && known.id.startsWith('custom:') ? { muscles: known.muscles } : {}),
              sets: done,
            });
          }
          if (exercises.length) clean.push({ completedAt: new Date(at).toISOString(), dayName: text(w?.dayName, 80), exercises });
        }
        if (!clean.length) return error('Нет подходов с повторами — записывать нечего.', 400);
        const table = sessionsTable(client.clientId);
        const existing = (await listAll<SessionRecord>(table, 400)).filter((s) => s.programId === programId);
        const sig = (date: string, ex: SessionExercise[]) =>
          date.slice(0, 10) + JSON.stringify(ex.map((e) => [e.exerciseId, e.sets.map((s) => [s.weight, s.reps])]));
        const seen = new Set(existing.map((s) => sig(s.completedAt, s.exercises)));
        let added = 0;
        let skipped = 0;
        const records: unknown[] = [];
        // Oldest first: each later one is the latest for its hints and records.
        for (const w of clean.sort((x, y) => x.completedAt.localeCompare(y.completedAt))) {
          if (seen.has(sig(w.completedAt, w.exercises))) {
            skipped++;
            continue;
          }
          const [fresh] = await db.get<ProgramRecord>(programsTable(trainerId), [programId]);
          const now = fresh || program;
          const day = now.days.find((d) => d.id === dayId)!;
          const done = await recordWorkout({
            access: { program: now, ownerId: client.clientId, role: 'trainer', name: profile.name },
            table: draftTable(client.clientId, programId, dayId),
            trainerId,
            programId,
            day: { ...day, name: w.dayName || day.name },
            sessionId: randomId(),
            completedAt: w.completedAt,
            feedback: '',
            matched: w.exercises,
            performed: w.exercises,
            before: undefined,
          });
          if (!done) return error(`Записано ${added}, дальше не удалось сохранить. Повторите — записанные не задвоятся.`, 500);
          seen.add(sig(w.completedAt, w.exercises));
          records.push(...done.records);
          added++;
        }
        return json({ added, skipped, programId, dayId, records }, added ? 201 : 200);
      },
    ],

    /**
     * Turns a free workout into a program day: appended to one of the client's programs, or the first day of a new one.
     * The program's next day stays as it was — this workout is already done.
     */
    'POST /api/free/:clientId/save': [
      requireAuth(),
      async (ctx: Ctx) => {
        const profile = await trainerOnly(ctx);
        if (!profile) return error('Доступ только для тренера.', 403);
        const trainerId = ctx.user!.userId;
        const client = await findClient(trainerId, ctx.params.clientId);
        if (!client) return error('Клиент не найден.', 404);
        const b = ctx.body || {};
        const dayName = text(b.dayName, 80);
        if (!dayName) return error('Назовите тренировку.', 400);
        const list: any[] = Array.isArray(b.exercises) ? b.exercises.slice(0, 30) : [];
        if (!list.length) return error('Добавьте упражнения.', 400);
        const findKnown = knownExercises(trainerId);
        const exercises: ProgramExercise[] = [];
        for (const x of list) {
          const known = await findKnown(String(x?.exerciseId));
          const extra = cleanExtra(x);
          const sets = Math.round(Number(x?.sets));
          if (!known || !extra || !(sets >= 1 && sets <= 10)) return error('Проверьте подходы и повторы.', 400);
          if (exercises.some((e) => e.exerciseId === known.id)) continue;
          // Muscles chosen for an own exercise in the source program come along (a copied workout).
          exercises.push(toProgramExercise({ ...extra, sets, muscles: Array.isArray(x?.muscles) ? x.muscles : undefined }, known));
        }
        const at = nowIso();
        const table = programsTable(trainerId);
        if (b.programId) {
          const [program] = await db.get<ProgramRecord>(table, [String(b.programId)]);
          if (!program || program.trainerId !== trainerId || program.clientId !== client.clientId || program.free)
            return error('Программа не найдена.', 404);
          if (program.days.length >= 14) return error('В программе уже 14 тренировок.', 400);
          const used = new Set(program.days.map((d) => d.id));
          let n = program.days.length + 1;
          while (used.has('day-' + n)) n++;
          const day: ProgramDay = { id: 'day-' + n, name: dayName, exercises };
          const { id: _drop, ...rest } = program as ProgramRecord & { id?: string };
          const [ok] = await db.update(table, [{ id: String(b.programId), record: { ...rest, days: [...program.days, day], updatedAt: at } }]);
          return ok ? json({ programId: b.programId, dayId: day.id, programName: program.name }) : error('Не удалось сохранить.', 500);
        }
        const name = text(b.programName, 100) || 'Программа';
        // «Одна тренировка три раза в неделю» (told to the model): the plan of the weekly volume.
        const perWeek = perWeekOf(b.perWeek, 1);
        const record: ProgramRecord = {
          trainerId,
          trainerName: profile.name,
          clientId: client.clientId,
          clientName: client.clientName,
          name,
          ...(perWeek ? { perWeek } : {}),
          days: [{ id: 'day-1', name: dayName, exercises }],
          createdAt: at,
          updatedAt: at,
        };
        const [programId] = await db.add(table, [record]);
        if (!programId) return error('Не удалось сохранить.', 500);
        await db.add(assignmentsTable(client.clientId), [
          { trainerId, trainerName: profile.name, programId, programName: name, assignedAt: at } satisfies AssignmentRecord,
        ]);
        return json({ programId, dayId: 'day-1', programName: name }, 201);
      },
    ],

    'POST /api/programs/:programId/archive': [
      requireAuth(),
      async (ctx: Ctx) => {
        if (!(await trainerOnly(ctx))) return error('Доступ только для тренера.', 403);
        const trainerId = ctx.user!.userId;
        const [program] = await db.get<ProgramRecord>(programsTable(trainerId), [ctx.params.programId]);
        if (!program || program.trainerId !== trainerId) return error('Программа не найдена.', 404);
        const { id: _drop, ...rest } = program as ProgramRecord & { id?: string };
        const [ok] = await db.update(programsTable(trainerId), [
          { id: ctx.params.programId, record: { ...rest, archived: !!ctx.body?.archived } },
        ]);
        return ok ? json({ saved: true }) : error('Не удалось сохранить.', 500);
      },
    ],

    'GET /api/my-programs': [
      requireAuth(),
      async (ctx: Ctx) => {
        const userId = ctx.user!.userId;
        const profile = await getProfile(userId);
        if (profile?.role !== 'client') return error('Доступ только для клиента.', 403);
        const keys = await activeKeysOf(userId);
        // Moved to the archive by every trainer: the app shows only that.
        if (keys.archived) return json({ coaches: [], programs: [], live: null, archived: true });
        const programs: Array<ProgramRecord & { id: string }> = [];
        const coaches = [];
        for (const key of keys) {
          const assignments = await listAll<AssignmentRecord>(assignmentsTable(key.clientId));
          for (const a of assignments) {
            if (a.trainerId !== key.trainerId) continue;
            const [program] = await db.get<ProgramRecord>(programsTable(a.trainerId), [a.programId]);
            if (program && program.clientId === key.clientId && !program.archived && !program.free)
              programs.push({ ...program, id: a.programId });
          }
          const client = await findClient(key.trainerId, key.clientId);
          const trainerAvatar = (await getProfile(key.trainerId))?.avatar;
          coaches.push({
            trainerId: key.trainerId,
            trainerName: key.trainerName,
            ...(trainerAvatar ? { trainerAvatar } : {}),
            checkedInAt: client?.checkedInAt || null,
            visits: client?.visits || [],
            ...(client?.avatar ? { avatar: client.avatar } : {}),
            ...(client?.phases ? { phases: client.phases } : {}),
          });
        }
        programs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        // A workout going on right now (sets done in the last 3 hours, not finished): the client can follow it.
        // One left open longer is recorded by itself (see finishStale), and its program shows the next day.
        const nowMs = Date.parse(nowIso());
        let live: { programId: string; dayId: string; dayName: string; updatedAt: string; updatedByRole?: Role } | null = null;
        const autoFinished: AutoFinished[] = [];
        for (const [i, p] of programs.entries()) {
          let recorded = false;
          for (const d of p.days) {
            const draft = await first<DraftRecord & { id: string }>(draftTable(p.clientId, p.id, d.id));
            if (!draft || draft.closed) continue;
            const done = await finishStale(p, p.id, d.id, draft);
            if (done) {
              autoFinished.push(done);
              recorded = true;
              continue;
            }
            if (nowMs - Date.parse(draft.updatedAt) > STALE_DRAFT_MS) continue;
            if (!draft.exercises.some((e) => e.sets.some((x) => x.reps > 0))) continue;
            if (!live || draft.updatedAt > live.updatedAt)
              live = { programId: p.id, dayId: d.id, dayName: d.name, updatedAt: draft.updatedAt, updatedByRole: draft.updatedByRole };
          }
          if (recorded) {
            const [fresh] = await db.get<ProgramRecord>(programsTable(p.trainerId), [p.id]);
            if (fresh) programs[i] = { ...fresh, id: p.id };
          }
        }
        return json({ coaches, programs, live, ...(autoFinished.length ? { autoFinished } : {}) });
      },
    ],

    'GET /api/workout/:trainerId/:programId/:dayId': [
      requireAuth(),
      async (ctx: Ctx) => {
        const { trainerId, programId, dayId } = ctx.params;
        const access = await workoutOwner(ctx.user!.userId, trainerId, programId);
        if (!access) return error('Нет доступа к тренировке.', 403);
        const { ownerId } = access;
        let { program } = access;
        if (!program.days.some((d) => d.id === dayId)) return error('Тренировка не найдена.', 404);
        // Workouts of this program left open long ago are recorded first: this one opens anew, its hints and the
        // next day follow them.
        const autoFinished = await finishStaleOf(program, programId);
        if (autoFinished.length) program = (await db.get<ProgramRecord>(programsTable(trainerId), [programId]))[0] || program;
        const day = program.days.find((d) => d.id === dayId);
        if (!day) return error('Тренировка не найдена.', 404);
        const equipmentOf = equipmentLookup(trainerId);
        const art = await artOf(trainerId);
        const lastOf = lastResultReader(ownerId);
        const exercises = await Promise.all(
          day.exercises.map(async (e) => {
            const last = await lastOf(e.exerciseId);
            return {
              ...withArt(e, art),
              equipment: await equipmentOf(e.exerciseId),
              previousSets: last?.sets || [],
              previousAt: last?.completedAt || null,
              ...(last?.note ? { previousNote: last.note } : {}),
            };
          }),
        );
        const draft = await first<DraftRecord>(draftTable(ownerId, programId, dayId));
        const client = await findClient(trainerId, program.clientId);
        return json({
          draft: draft?.closed ? null : draft || null,
          // When the client was marked «Пришёл»: the journal shows the time spent in the gym.
          checkedInAt: client?.checkedInAt || null,
          ...(client?.notes?.restrictions?.length ? { restrictions: client.notes.restrictions } : {}),
          // An open workout takes set counts changed in the program after it was started.
          programUpdatedAt: program.updatedAt || program.createdAt,
          revision: draft?.revision || null,
          ownerId,
          ownerName: program.clientName,
          actorRole: access.role,
          programId,
          programName: program.name,
          trainerId,
          days: program.days.map((d) => ({ id: d.id, name: d.name, exerciseIds: d.exercises.map((e) => e.exerciseId) })),
          nextDayId: program.nextDayId || program.days[0]?.id,
          day: { ...day, exercises },
          ...(autoFinished.length ? { autoFinished } : {}),
          ...(program.free ? { lastFree: program.lastFree || [] } : {}),
        });
      },
    ],

    'GET /api/previous/:trainerId/:programId/:exerciseId': [
      requireAuth(),
      async (ctx: Ctx) => {
        const { trainerId, programId, exerciseId } = ctx.params;
        const access = await workoutOwner(ctx.user!.userId, trainerId, programId);
        if (!access) return error('Нет доступа к тренировке.', 403);
        const last = await lastResultReader(access.ownerId)(exerciseId);
        const art = (await artOf(trainerId))[exerciseId];
        return json({
          equipment: await equipmentLookup(trainerId)(exerciseId),
          ...(art ? { art } : {}),
          previousSets: last?.sets || [],
          previousAt: last?.completedAt || null,
          ...(last?.note ? { previousNote: last.note } : {}),
        });
      },
    ],

    /** The open workout as it is now, for a journal open on another phone (polled while it is on screen). */
    'GET /api/draft/:trainerId/:programId/:dayId': [
      requireAuth(),
      async (ctx: Ctx) => {
        const { trainerId, programId, dayId } = ctx.params;
        const access = await workoutOwner(ctx.user!.userId, trainerId, programId);
        if (!access) return error('Нет доступа к тренировке.', 403);
        const draft = await first<DraftRecord>(draftTable(access.ownerId, programId, dayId));
        if (!draft) return json({ revision: null, closed: false, exercises: null });
        const { id: _id, ...rest } = draft as DraftRecord & { id?: string };
        return json({ ...rest, revision: draft.revision || null, closed: !!draft.closed });
      },
    ],

    'POST /api/draft': [
      requireAuth(),
      async (ctx: Ctx) => {
        const b = ctx.body || {};
        if (!b.trainerId || !b.programId || !b.dayId || !Array.isArray(b.exercises))
          return error('Некорректный черновик', 400);
        const access = await workoutOwner(ctx.user!.userId, b.trainerId, b.programId);
        if (!access) return error('Нет доступа', 403);
        const day = access.program.days.find((d) => d.id === b.dayId);
        if (!day) return error('Тренировка не найдена', 404);
        const submitted = b.exercises as SessionExercise[];
        if (
          JSON.stringify(b).length > 200000 ||
          submitted.some((e) => !Array.isArray(e?.sets) || e.sets.length > 10 || !e.sets.every(validSet))
        )
          return error('Проверьте вес, повторы и RIR', 400);
        const table = draftTable(access.ownerId, b.programId, b.dayId);
        for (let attempt = 0; ; attempt++) {
          const current = await first<DraftRecord & { id: string }>(table);
          let entries = submitted;
          let feedback = text(b.feedback, 500);
          let merged = false;
          if (current && (current.revision || null) !== (b.baseRevision || null)) {
            // Saved meanwhile on the other phone. Old apps (no base sent) are asked to reload, as before.
            if (!Array.isArray(b.base))
              return error('Запись уже изменена на другом устройстве. Обновите журнал перед продолжением.', 409);
            const base = baseOf(b.base);
            if (current.closed) {
              const late = await addToFinished(access, table, current, base, submitted, feedback, b.baseFeedback);
              if (!late) return error('Эту тренировку уже завершили. Обновите журнал.', 409);
              return json({ saved: true, closed: true, amended: late.amended, revision: late.revision, exercises: late.merged, updatedByRole: current.updatedByRole });
            }
            entries = mergeEntries(base, submitted, current.exercises || []);
            feedback = text(mergeText(typeof b.baseFeedback === 'string' ? b.baseFeedback : null, feedback, current.feedback || ''), 500);
            merged = true;
          }
          // The program may have changed under the journal: entries fit the day as it is now.
          const fitted = fitPlan(day.exercises, entries);
          const exercises = await matchPlan(b.trainerId, day, fitted);
          if (!exercises) return error('Состав тренировки не совпадает с программой.', 400);
          const updatedAt = nowIso();
          const revision = randomId();
          const saved = exercises.map((e) => ({ ...e, sets: e.sets.map(cleanSet) }));
          const record: DraftRecord = {
            exercises: saved,
            updatedAt,
            revision,
            closed: false,
            feedback,
            updatedByRole: access.role,
            ...(DATE_RE.test(String(b.localDate || '')) ? { localDate: String(b.localDate) } : {}),
          };
          if (!(await writeDraft(table, current, record))) {
            // The other phone saved in the same moment: read again and merge with it.
            if (attempt < 5) continue;
            return error('Не удалось сохранить: телефоны сохраняют одновременно. Повторите.', 503);
          }
          // A new set ticked (by the client herself, or by the trainer from the client card): she is in the gym.
          if (doneCount(saved) > doneCount(current && !current.closed ? current.exercises : []))
            await checkInByRecording(b.trainerId, access.ownerId, b.localDate);
          // Merged with the other phone's entries or fitted to the program: the journal takes this version.
          const changed = merged || JSON.stringify(fitted) !== JSON.stringify(submitted);
          return json({ saved: true, updatedAt, revision, ...(changed ? { exercises: saved, feedback, merged } : {}) });
        }
      },
    ],

    'POST /api/sessions': [
      requireAuth(),
      async (ctx: Ctx) => {
        const b = ctx.body || {};
        const trainerId = text(b.trainerId, 200);
        const programId = text(b.programId, 200);
        const dayId = text(b.dayId, 200);
        if (!trainerId || !programId || !dayId || !Array.isArray(b.exercises))
          return error('Некорректные данные тренировки.', 400);
        const access = await workoutOwner(ctx.user!.userId, trainerId, programId);
        if (!access) return error('Нет доступа к тренировке.', 403);
        const { program, ownerId } = access;
        const table = draftTable(ownerId, programId, dayId);
        const day = program.days.find((d) => d.id === dayId);
        if (!day) return error('Тренировка не найдена.', 404);
        const submitted = b.exercises as SessionExercise[];
        if (submitted.some((e) => !Array.isArray(e?.sets) || e.sets.length > 10 || !e.sets.every(validSet)))
          return error('Заполните корректно вес, повторы и RIR.', 400);
        // A workout left unfinished on an earlier day can be recorded with its own date (up to 14 days back).
        const nowMs = new Date(nowIso()).getTime();
        const requested = typeof b.completedAt === 'string' ? Date.parse(b.completedAt) : NaN;
        const completedAt =
          Number.isFinite(requested) && requested <= nowMs + 60000 && requested >= nowMs - 14 * 86400000
            ? new Date(requested).toISOString()
            : nowIso();
        // The record's id is known before the draft is closed, so late entries from the other phone find it.
        const sessionId = randomId();
        let matched: SessionExercise[] | null = null;
        let performed: SessionExercise[] = [];
        let feedback = text(b.feedback, 500);
        let before: (DraftRecord & { id: string }) | undefined;
        for (let attempt = 0; ; attempt++) {
          const current = await first<DraftRecord & { id: string }>(table);
          let entries = submitted;
          feedback = text(b.feedback, 500);
          if (current && (current.revision || null) !== (b.baseRevision || null)) {
            if (!Array.isArray(b.base)) return error('Журнал изменён или уже завершён. Обновите его перед продолжением.', 409);
            const base = baseOf(b.base);
            if (current.closed) {
              // Finished on the other phone meanwhile (or this one's answer was lost and it is sent again):
              // this phone's entries go into that record, nothing is recorded twice.
              const late = await addToFinished(access, table, current, base, submitted, feedback, b.baseFeedback);
              if (!late) return error('Журнал изменён или уже завершён. Обновите его перед продолжением.', 409);
              return json({ saved: true, sessionId: current.sessionId, amended: late.amended, records: [] });
            }
            // Saved meanwhile on the other phone: both phones' entries are recorded.
            entries = mergeEntries(base, submitted, current.exercises || []);
            feedback = text(mergeText(typeof b.baseFeedback === 'string' ? b.baseFeedback : null, feedback, current.feedback || ''), 500);
          }
          matched = await matchPlan(trainerId, day, fitPlan(day.exercises, entries));
          if (!matched) return error('Состав тренировки не совпадает с программой.', 400);
          performed = await performedOf(trainerId, day, matched);
          if (!performed.length) return error('Нет выполненных подходов. Черновик сохранён — продолжите позже.', 400);
          // The finished workout keeps its entries: the other phone's late entries are merged into its record.
          const closed: DraftRecord = {
            exercises: matched.map((e) => ({ ...e, sets: e.sets.map(cleanSet) })),
            updatedAt: completedAt,
            closed: true,
            revision: randomId(),
            sessionId,
            closedAt: nowIso(),
            feedback,
            updatedByRole: access.role,
          };
          if (await writeDraft(table, current, closed)) {
            before = current;
            break;
          }
          // The other phone saved (or finished) in the same moment: read again.
          if (attempt >= 5) return error('Не удалось сохранить: телефоны сохраняют одновременно. Повторите.', 503);
        }
        const done = await recordWorkout({
          access,
          table,
          trainerId,
          programId,
          day,
          sessionId,
          completedAt,
          feedback,
          matched: matched!,
          performed,
          before,
          localDate: b.localDate,
        });
        if (!done) return error('Не удалось сохранить тренировку.', 500);
        return json(
          done.updated
            ? { saved: true, sessionId, records: done.records }
            : { saved: true, sessionId, records: done.records, warning: 'Результат сохранён. Следующий день выберите вручную.' },
          201,
        );
      },
    ],
  });
}
