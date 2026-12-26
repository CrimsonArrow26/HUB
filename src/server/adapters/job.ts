import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * Holds a program and everything it starts, also when the ones in between have gone. Windows calls this a job
 * object. If the hub dies, Windows ends whatever is still in it.
 */
export type Job = {
  /** Gives what is left `graceMs` to finish, then ends it. Returns how many programs had to be ended. */
  end(graceMs: number): Promise<number>;
};

const EXTENDED_LIMITS = 9;
const EXTENDED_LIMITS_SIZE = 144;
const LIMIT_FLAGS_AT = 16;
const KILL_ON_JOB_CLOSE = 0x2000;
const ACCOUNTING = 1;
const ACCOUNTING_SIZE = 48;
const ACTIVE_PROCESSES_AT = 40;
const SET_QUOTA_AND_TERMINATE = 0x0101;
const CHECK_EVERY_MS = 50;

type Kernel = {
  CreateJobObjectW(security: null, name: null): bigint;
  SetInformationJobObject(job: bigint, kind: number, info: Buffer, size: number): number;
  QueryInformationJobObject(job: bigint, kind: number, info: Buffer, size: number, written: null): number;
  OpenProcess(access: number, inherit: number, pid: number): bigint;
  AssignProcessToJobObject(job: bigint, process: bigint): number;
  TerminateJobObject(job: bigint, code: number): number;
  CloseHandle(handle: bigint): number;
};

let kernel: Kernel | null | undefined;

/** Null if this Node can't call Windows directly, which is an experimental feature. */
function loadKernel(): Kernel | null {
  try {
    const { dlopen } = createRequire(import.meta.url)('node:ffi') as typeof import('node:ffi');
    const { functions } = dlopen('kernel32.dll', {
      CreateJobObjectW: { arguments: ['pointer', 'pointer'], return: 'pointer' },
      SetInformationJobObject: { arguments: ['pointer', 'i32', 'pointer', 'u32'], return: 'i32' },
      QueryInformationJobObject: { arguments: ['pointer', 'i32', 'pointer', 'u32', 'pointer'], return: 'i32' },
      OpenProcess: { arguments: ['u32', 'i32', 'u32'], return: 'pointer' },
      AssignProcessToJobObject: { arguments: ['pointer', 'pointer'], return: 'i32' },
      TerminateJobObject: { arguments: ['pointer', 'u32'], return: 'i32' },
      CloseHandle: { arguments: ['pointer'], return: 'i32' },
    });
    return functions as unknown as Kernel;
  } catch (error) {
    console.error('Programs that agents leave behind can\'t be ended:', error);
    return null;
  }
}

/** Call it right after starting the program, before it can start others. Null if Windows refuses. */
export function holdInJob(pid: number): Job | null {
  const windows = (kernel ??= loadKernel());
  if (!windows) return null;
  const job = windows.CreateJobObjectW(null, null);
  if (!job) return null;
  const limits = Buffer.alloc(EXTENDED_LIMITS_SIZE);
  limits.writeUInt32LE(KILL_ON_JOB_CLOSE, LIMIT_FLAGS_AT);
  const program = windows.OpenProcess(SET_QUOTA_AND_TERMINATE, 0, pid);
  const isHeld = program && windows.SetInformationJobObject(job, EXTENDED_LIMITS, limits, limits.length) && windows.AssignProcessToJobObject(job, program);
  if (program) windows.CloseHandle(program);
  if (!isHeld) {
    windows.CloseHandle(job);
    return null;
  }

  const countActive = () => {
    const info = Buffer.alloc(ACCOUNTING_SIZE);
    return windows.QueryInformationJobObject(job, ACCOUNTING, info, info.length, null) ? info.readUInt32LE(ACTIVE_PROCESSES_AT) : 0;
  };
  async function finish(graceMs: number): Promise<number> {
    for (const end = Date.now() + graceMs; countActive() > 0 && Date.now() < end; ) await sleep(CHECK_EVERY_MS);
    const left = countActive();
    if (left > 0) windows!.TerminateJobObject(job, 1);
    windows!.CloseHandle(job);
    return left;
  }
  let ending: Promise<number> | undefined;
  return { end: (graceMs) => (ending ??= finish(graceMs)) };
}
