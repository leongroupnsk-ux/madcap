import { extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { ParseError, type FileKind, type Parsed } from './parse';

/** Фид на 20 МБ занимает при разборе до 450 МБ; честный файл на 10 000 строк разбирается за секунды */
const LIMITS = { memoryMb: 768, timeoutMs: 60_000 };

const CODE = `
const { parentPort, workerData } = require('node:worker_threads');
import(workerData.parser).then(async (parser) => {
  try {
    parentPort.postMessage({ parsed: await parser.parseFile(workerData.kind, Buffer.from(workerData.data)) });
  } catch (e) {
    if (!(e instanceof parser.ParseError)) throw e;
    parentPort.postMessage({ refused: e.message });
  }
});`;

let last: Promise<unknown> = Promise.resolve();

/**
 * Разбор файла поставщика в отдельном потоке с пределом памяти и времени, по одному файлу за раз. Файл приходит извне,
 * и предусмотреть все его странности нельзя: диапазон на весь лист, огромное дерево, неудачное выражение. В основном
 * потоке любая из них останавливала бы сайт для всех, здесь — только этот импорт, с понятной причиной.
 */
export function parseInWorker(kind: FileKind, data: Buffer, limits = LIMITS): Promise<Parsed> {
  const run = last.then(() => parse(kind, data, limits));
  last = run.catch(() => undefined);
  return run;
}

function parse(kind: FileKind, data: Buffer, limits: typeof LIMITS): Promise<Parsed> {
  return new Promise((resolve, reject) => {
    // В сборке рядом лежит parse.js, в тестах — parse.ts: его Node выполняет сам
    const parser = pathToFileURL(join(__dirname, `parse${extname(__filename)}`)).href;
    const worker = new Worker(CODE, { eval: true, workerData: { parser, kind, data }, resourceLimits: { maxOldGenerationSizeMb: limits.memoryMb } });
    const tooHard = () => new ParseError('Файл слишком сложный для разбора. Удалите лишние листы и оформление или разбейте его на части.');
    const timer = setTimeout(() => finish(() => reject(tooHard())), limits.timeoutMs);
    const finish = (settle: () => void) => {
      clearTimeout(timer);
      settle();
      void worker.terminate();
    };
    worker.on('message', (m: { parsed?: Parsed; refused?: string }) => finish(() => (m.parsed ? resolve(m.parsed) : reject(new ParseError(m.refused)))));
    worker.on('error', (e: Error & { code?: string }) => finish(() => reject(e.code === 'ERR_WORKER_OUT_OF_MEMORY' ? tooHard() : e)));
    worker.on('exit', (code) => finish(() => reject(new Error(`Поток разбора завершился с кодом ${code}`))));
  });
}
