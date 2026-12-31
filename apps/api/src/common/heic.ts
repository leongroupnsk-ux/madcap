import { BadRequestException, HttpException, HttpStatus } from '@nestjs/common';
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';

/** Снимок iPhone в режиме HEIF Max — 48,8 Мп */
export const MAX_PIXELS_HEIC = 50_000_000;
export const HEIC_UNREADABLE = 'Не удалось прочитать HEIC — сохраните фото как JPG';
/** Больше не хранится ни одно фото: самое крупное — фото товара */
const MAX_SIDE = 2000;
/** Обычный снимок 48 Мп занимает 260 МБ, с урезанным диапазоном яркости или 10-битный — до 440. Без потолка файл с поддельным размером в заголовке раздул бы память до 2 ГБ, и упал бы весь API */
const WASM_MEMORY_MB = 450;
/** Файлов у декодера вместе с тем, что в работе: каждый ждёт в памяти целиком */
const MAX_QUEUE = 8;

/** Хуки для тестов: короткое время и сломанный декодер */
export const heicOptions = { lib: 'libheif-js/wasm-bundle', timeoutMs: 20_000 };

const CODE = `
const { parentPort, workerData } = require('node:worker_threads');
const { crc32, deflateSync } = require('node:zlib');
const { lib, data, icc, maxSide, maxPixels, maxBytes } = workerData;

// resourceLimits потока память WASM не считает
const grow = WebAssembly.Memory.prototype.grow;
WebAssembly.Memory.prototype.grow = function (pages) {
  if (this.buffer.byteLength + pages * 65536 > maxBytes) throw new RangeError('предел памяти декодера');
  return grow.call(this, pages);
};
const heif = require(lib);

function decode() {
  const file = heif.heif_context_alloc();
  heif.heif_context_set_maximum_image_size_limit(file, Math.ceil(Math.sqrt(maxPixels)));
  if (heif.heif_context_read_from_memory(file, data).code !== heif.heif_error_code.heif_error_Ok) return null;
  // В файле бывает несколько картинок (серия, карта HDR, глубина), и основная не обязана быть первой
  const main = heif.heif_js_context_get_primary_image_handle(file);
  if (!main || main.code) return null;
  const image = heif.heif_js_decode_image2(main, heif.heif_colorspace.heif_colorspace_RGB, heif.heif_chroma.heif_chroma_interleaved_RGBA);
  if (!image || image.code) return null;
  // Снимок iPhone сложен из плиток. Нечитаемую libheif молча закрашивает зелёным, оставляя только предупреждение
  const ptr = image.image.$$.ptr, count = heif._heif_image_get_decoding_warnings(ptr, 0, 0, 0);
  if (count > 0) {
    const at = heif._malloc(count * 12);
    heif._heif_image_get_decoding_warnings(ptr, 0, at, count);
    // Строка — код, подкод, указатель на текст. Спор описаний цвета (снимки Sony) — не порча: картинка цела
    const list = new Int32Array(heif.HEAPU8.buffer, at, count * 3);
    for (let i = 0; i < count; i++) if (list[i * 3 + 1] !== heif.heif_suberror_code.heif_suberror_NCLX_colr_VUI_mismatch.value) return null;
  }
  return image.channels.find((c) => c.id === heif.heif_channel.heif_channel_interleaved);
}

// Уменьшение усреднением: каждый исходный пиксель делится между соседними новыми по площади. Счёт в целых — без ошибок на краях.
// Результат — строки PNG: байт фильтра (0) и RGBA
function shrink({ data: src, width: w, height: h, stride }) {
  const scale = Math.min(1, maxSide / Math.max(w, h));
  const W = Math.max(1, Math.round(w * scale)), H = Math.max(1, Math.round(h * scale));
  const to = new Int32Array(w), part = new Float32Array(w);
  for (let x = 0; x < w; x++) {
    to[x] = Math.floor((x * W) / w) * 4;
    part[x] = Math.min(1, ((to[x] / 4 + 1) * w - x * W) / W);
  }
  const rows = Buffer.alloc((W * 4 + 1) * H), norm = (W * H) / (w * h);
  const line = new Float32Array(W * 4 + 4), sum = new Float32Array(W * 4);
  for (let y = 0, Y = 0; y < h; y++) {
    line.fill(0);
    for (let x = 0, i = y * stride; x < w; x++, i += 4) {
      const t = to[x], a = part[x], b = 1 - a;
      for (let c = 0; c < 4; c++) {
        line[t + c] += src[i + c] * a;
        line[t + 4 + c] += src[i + c] * b;
      }
    }
    const top = Math.min(1, ((Y + 1) * h - y * H) / H);
    for (let i = 0; i < sum.length; i++) sum[i] += line[i] * top;
    if ((y + 1) * H < (Y + 1) * h) continue;
    for (let i = 0, o = Y * (W * 4 + 1) + 1; i < sum.length; i++) {
      rows[o + i] = Math.min(255, sum[i] * norm + 0.5);
      sum[i] = line[i] * (1 - top);
    }
    Y++;
  }
  return { rows, width: W, height: H };
}

const chunk = (type, body) => {
  const out = Buffer.alloc(body.length + 12);
  out.writeUInt32BE(body.length, 0);
  out.write(type, 4, 'latin1');
  out.set(body, 8);
  out.writeUInt32BE(crc32(out.subarray(4, body.length + 8)), body.length + 8);
  return out;
};

// PNG без сжатия: у сырых пикселей sharp не принимает цветовой профиль, а без него снимок iPhone (Display P3) блёкнет
function png({ rows, width, height }) {
  const head = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 8, 6, 0, 0, 0]);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  return Buffer.concat([
    Buffer.from('\\x89PNG\\r\\n\\x1a\\n', 'latin1'),
    chunk('IHDR', head),
    ...(icc ? [chunk('iCCP', Buffer.concat([Buffer.from('icc\\0\\0'), deflateSync(icc)]))] : []),
    chunk('IDAT', deflateSync(rows, { level: 0 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

let pixels = null;
try {
  pixels = decode();
} catch (e) {
  // Ловушка WASM — битый файл завёл декодер в тупик; остальное — поломка у нас
  if (!(e instanceof WebAssembly.RuntimeError)) throw e;
}
parentPort.postMessage(pixels ? png(shrink(pixels)) : null);`;

const busy = () => new HttpException({ message: 'Сейчас загружают много фото — повторите через минуту' }, HttpStatus.TOO_MANY_REQUESTS);

let queued = 0;
let last: Promise<unknown> = Promise.resolve();

/**
 * HEIC → PNG до 2000 px с тем же цветовым профилем. sharp кодек HEVC не читает (патенты), поэтому декодирует libheif в
 * отдельном потоке, по одному файлу. Исходы разные: файл не читается — 400, очередь полна или файл не уложился во
 * время — 429, сломан сам декодер — обычная ошибка, то есть 500 и тревога.
 */
export async function decodeHeic(data: Buffer, icc?: Buffer): Promise<Buffer> {
  if (queued >= MAX_QUEUE) throw busy();
  queued++;
  const run = last.then(() => decode(data, icc)).finally(() => queued--);
  last = run.catch(() => undefined);
  return run;
}

function decode(data: Buffer, icc?: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // Внутри потока require искал бы модуль от текущей папки процесса, поэтому путь — отсюда
    const lib = createRequire(__filename).resolve(heicOptions.lib);
    const worker = new Worker(CODE, { eval: true, workerData: { lib, data, icc, maxSide: MAX_SIDE, maxPixels: MAX_PIXELS_HEIC, maxBytes: WASM_MEMORY_MB * 1048576 } });
    // Время — от начала работы, а не от постановки в очередь
    const timer = setTimeout(() => finish(() => reject(busy())), heicOptions.timeoutMs);
    const finish = (settle: () => void) => {
      clearTimeout(timer);
      settle();
      void worker.terminate();
    };
    worker.on('message', (png: Uint8Array | null) => finish(() => (png ? resolve(Buffer.from(png.buffer, png.byteOffset, png.byteLength)) : reject(new BadRequestException({ message: HEIC_UNREADABLE })))));
    worker.on('error', (e) => finish(() => reject(new Error(`Декодер HEIC: ${(e as Error).message}`))));
    worker.on('exit', (code) => finish(() => reject(new Error(`Декодер HEIC завершился с кодом ${code}`))));
  });
}
