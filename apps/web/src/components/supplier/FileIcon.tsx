import { DocumentIcon } from '../icons';
import s from './cabinet.module.css';

/** Значок «документ» у строк импорта и отчётов */
export function FileIcon({ muted }: { muted?: boolean }) {
  return <DocumentIcon size={24} className={`${s.fileIcon} ${muted ? s.fileIconMuted : ''}`} />;
}
