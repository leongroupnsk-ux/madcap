import { execFile } from 'node:child_process';
import { open } from 'node:fs/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** Минута 4K с iPhone на одном ядре небольшого сервера преобразуется несколько минут; дольше этого — сервер занят, и ждать нет смысла */
const CONVERT_TIMEOUT_MS = 20 * 60_000;
/** 4K. Кадр крупнее занимает столько памяти, что преобразование не уместится рядом с остальным API */
const MAX_VIDEO_PIXELS = 4096 * 2304;
export const tooLarge = ({ video: { width, height } }: VideoInfo) =>
  width * height > MAX_VIDEO_PIXELS ? `Слишком большое разрешение: ${width}×${height}, можно до 4K (3840×2160)` : null;
/** Одно видео 1080p: больше на странице товара не увидеть, а телефон покупателя качал бы лишнее */
const LONG_SIDE = 1920;
const SHORT_SIDE = 1080;

type Stream = {
  index: number; codec_type: string; codec_name?: string; codec_tag_string?: string; profile?: string; level?: number; pix_fmt?: string;
  width?: number; height?: number; color_transfer?: string; disposition?: { attached_pic?: number };
};
export type VideoInfo = {
  video: Stream & { width: number; height: number };
  audio: Stream | null;
  durationS: number;
  /** MOV: такой файл записывает iPhone, но не каждый браузер его откроет */
  mov: boolean;
  /** В файле записано место съёмки */
  geo: boolean;
  /** Описание ролика стоит до кадров: iPhone начинает показ, не скачивая файл целиком */
  headFirst: boolean;
};

/** Дело в самом файле: повторять бесполезно. Любая другая ошибка — сбой сервера, и о ролике она ничего не говорит */
export class UnplayableVideo extends Error {
  /** why — причина словами для поставщика, message — для журнала */
  constructor(message: string, readonly why = 'Файл повреждён или записан в формате, который мы не умеем обрабатывать.') {
    super(message);
  }
}

/** Так ffmpeg и ffprobe пишут о сервере, а не о файле: нет места или памяти, папка с файлами не подключена */
const SERVER_TROUBLE = /No space left|Cannot allocate memory|malloc of size|Too many open files|Input\/output error|No such file|Permission denied|Read-only file system/i;

/** Ошибка программы. Сказала, что файл не годится, — UnplayableVideo; не уложилась в срок, её остановили или её нет — сбой сервера */
function explain(e: unknown): unknown {
  const { code, killed, signal, stderr = '' } = e as { code?: unknown; killed?: boolean; signal?: string | null; stderr?: string };
  const said = stderr.trim().slice(-300);
  if (SERVER_TROUBLE.test(stderr)) return new Error(said);
  if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return new UnplayableVideo('в файле слишком много ошибок');
  if (killed) return new Error('обработка не уложилась в срок');
  if (signal) return new Error(`обработку остановила система (${signal})`);
  // 127 — оболочка не нашла ffmpeg
  return typeof code === 'number' && code !== 127 ? new UnplayableVideo(said || `код ${code}`) : e;
}

/** Порядок блоков MP4: moov (описание) до mdat (кадров). moof — ролик разбит на части, такой iPhone открывает не всегда */
async function headFirst(file: string): Promise<boolean> {
  const fd = await open(file);
  try {
    const head = Buffer.alloc(16);
    let moov = false;
    // У настоящего файла блоков верхнего уровня единицы
    for (let at = 0, n = 0; n < 100; n++) {
      const { bytesRead } = await fd.read(head, 0, 16, at);
      const type = bytesRead < 8 ? 'moof' : head.toString('latin1', 4, 8);
      if (type === 'moof') return false;
      if (type === 'mdat') return moov;
      moov ||= type === 'moov';
      // 1 — длина записана дальше восемью байтами, 0 — блок до конца файла
      const size = head.readUInt32BE(0) === 1 ? Number(head.readBigUInt64BE(8)) : head.readUInt32BE(0);
      if (size < 8) return false;
      at += size;
    }
    return false;
  } finally {
    await fd.close();
  }
}

/** Что в файле. null — видеодорожки нет; файл не читается — UnplayableVideo */
export async function readVideo(file: string): Promise<VideoInfo | null> {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { timeout: 20_000 }).catch((e) => {
    throw explain(e);
  });
  const { streams = [], format = {} } = JSON.parse(stdout) as { streams?: Stream[]; format?: { duration?: string; format_name?: string; tags?: Record<string, string> } };
  // Обложка ролика — тоже «видео», из одного кадра
  const video = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  if (!format.format_name?.includes('mp4') || !video?.width || !video.height) return null;
  const tags = format.tags ?? {};
  return {
    video: video as VideoInfo['video'],
    // Новые iPhone пишут вторую дорожку с объёмным звуком, которую понимают только они: у неё кодек неизвестен
    audio: streams.find((s) => s.codec_type === 'audio' && s.codec_name && s.codec_name !== 'none') ?? null,
    durationS: Number(format.duration ?? 0),
    mov: tags.major_brand?.trim() === 'qt',
    geo: Object.keys(tags).some((k) => /location/i.test(k)),
    headFirst: await headFirst(file),
  };
}

const PROFILES = new Set(['Constrained Baseline', 'Baseline', 'Main', 'High']);

/**
 * Что сделать с роликом, чтобы его открыл iPhone и любой другой телефон: H.264 (8 бит, 4:2:0, до уровня 4.2) и звук AAC в MP4
 * с описанием в начале. Дорожка, которая уже такая, переносится как есть. HEVC iPhone играет и сам, но Firefox и часть
 * компьютеров и Android — нет, поэтому он тоже становится H.264.
 */
export function planOf(v: VideoInfo) {
  const { codec_name, profile, pix_fmt, level, width, height, codec_tag_string } = v.video;
  const copyVideo =
    codec_name === 'h264' && PROFILES.has(profile ?? '') && /^yuvj?420p$/.test(pix_fmt ?? '') && level !== undefined && level > 0 && level <= 42 && Math.max(width, height) <= LONG_SIDE;
  const copyAudio = !v.audio || v.audio.codec_name === 'aac';
  return { copyVideo, copyAudio, ready: copyVideo && copyAudio && codec_tag_string === 'avc1' && v.headFirst && !v.mov && !v.geo };
}

/** Не больше 1080p в любой ориентации, стороны чётные — иначе кодек их не примет */
const side = (name: 'iw' | 'ih') => `'trunc(${name}*min(1,min(${LONG_SIDE}/max(iw,ih),${SHORT_SIDE}/min(iw,ih)))/2)*2'`;
const SCALE = `scale=w=${side('iw')}:h=${side('ih')}`;
/** HDR с iPhone (HLG) задуман так, чтобы его понимал и обычный экран; остаётся перевести широкий охват цвета в обычный, иначе картинка блёклая */
const FROM_HLG = 'colorspace=iall=bt2020:itrc=bt2020-10:all=bt709:format=yuv420p';

/** Магазин важнее ролика: самый низкий приоритет, а если памяти не хватит, система остановит ffmpeg, а не API */
const YIELD = 'if [ -w /proc/self/oom_score_adj ]; then echo 1000 > /proc/self/oom_score_adj; fi; exec nice -n 19 "$@"';

/** Приводит ролик к виду из planOf. Один поток: на сервере два ядра, и одно всегда остаётся магазину. Сведения о съёмке (место, телефон) не переносятся */
export async function convertVideo(input: string, output: string, v: VideoInfo): Promise<void> {
  const { copyVideo, copyAudio } = planOf(v);
  const filters = [SCALE, ...(v.video.color_transfer === 'arib-std-b67' ? [FROM_HLG] : [])].join(',');
  const args = [
    '-nostdin', '-v', 'error', '-threads', '1', '-i', input,
    '-map', `0:${v.video.index}`, ...(v.audio ? ['-map', `0:${v.audio.index}`] : []), '-map_metadata', '-1', '-map_chapters', '-1',
    ...(copyVideo
      ? ['-c:v', 'copy']
      : ['-vf', filters, '-filter_threads', '1', '-fpsmax', '30', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-maxrate', '6M', '-bufsize', '12M', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-threads', '1']),
    '-tag:v', 'avc1',
    ...(copyAudio ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '128k', '-ac', '2']),
    '-movflags', '+faststart', '-f', 'mp4', '-y', output,
  ];
  await run('sh', ['-c', YIELD, 'sh', 'ffmpeg', ...args], { timeout: CONVERT_TIMEOUT_MS, killSignal: 'SIGKILL' }).catch((e) => {
    throw explain(e);
  });
}
