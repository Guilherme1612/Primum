import { scrub, type Log } from './log.ts';
import { testMs } from './test-knobs.ts';

const sampleMs = 5 * 60_000;

// How often a process samples its memory and CPU, and the server prunes the logs.
export function sampleEveryMs(): number {
  return testMs('SAMPLE_MS', sampleMs);
}

export type Sample = () => { memoryMb: number; cpuPercent: number };

// This process alone: its resident memory, and its CPU time since the last sample.
function processSample(): Sample {
  let cpu = process.cpuUsage();
  let at = performance.now();
  return () => {
    const nextCpu = process.cpuUsage();
    const nextAt = performance.now();
    const usedMs = (nextCpu.user - cpu.user + nextCpu.system - cpu.system) / 1000;
    const cpuPercent = nextAt > at ? (100 * usedMs) / (nextAt - at) : 0;
    cpu = nextCpu;
    at = nextAt;
    return { memoryMb: Math.round(process.memoryUsage.rss() / 1024 / 1024), cpuPercent: Math.round(cpuPercent * 10) / 10 };
  };
}

// Logs the process's memory and CPU every 5 minutes, and an error no code caught, which
// still ends the process as before.
export function logProcess(log: Log, sample: Sample = processSample()): void {
  setInterval(() => log.write({ event: 'resources', ...sample() }), sampleEveryMs()).unref();
  process.on('uncaughtExceptionMonitor', (error) => {
    const name = error instanceof Error ? error.name : typeof error;
    const frames = error instanceof Error ? (error.stack ?? '').split('\n').filter((line) => /^\s+at /.test(line)) : [];
    try {
      log.write({ event: 'uncaught', name: scrub(name, 80), stack: scrub(frames.map((line) => line.trim()).join('\n'), 4000) });
    } catch {}
  });
}
