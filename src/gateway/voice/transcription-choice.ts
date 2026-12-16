export type TranscriptionMode = 'openai' | 'xai' | 'auto';
export type TranscriptionChoice = {version:1; mode:TranscriptionMode; revision:string};
// Called only after requireAccountAccess. Revocation must not select a new provider.
export function canWriteTranscriptionChoice(owner: boolean, current: TranscriptionMode | undefined, next: unknown): boolean {
  return owner || (current === 'auto' && next === 'unset');
}

export function readTranscriptionChoice(value:unknown):TranscriptionChoice|null {
  const item = value as Partial<TranscriptionChoice> | null;
  if (item?.version !== 1 || !['openai','xai','auto'].includes(item.mode || '') || typeof item.revision !== 'string' || !item.revision.trim()) return null;
  return {version:1,mode:item.mode as TranscriptionMode,revision:item.revision};
}
export class ChoiceError extends Error {}
export async function transcribeWithChoice<T>(requested:unknown, revision:unknown, read:()=>unknown, send:(p:'openai'|'xai',verify:()=>void)=>Promise<T>):Promise<T> {
  // Compatibility: clients that pinned a single provider never trigger a fallback.
  if (revision === undefined && (requested === 'openai' || requested === 'xai')) return send(requested,()=>{});
  const check = () => {
    const current=readTranscriptionChoice(read());
    if (!current || current.revision !== revision || current.mode !== requested) throw new ChoiceError('Choose a cloud transcription provider in Settings → Voice, then record again.');
    return current.mode;
  };
  const mode=check();
  if (mode!=='auto') return send(mode,check);
  try { return await send('openai',check); }
  catch (error) {
    // A change or revocation during the first attempt invalidates this recording.
    if (check()!=='auto') throw error;
    return send('xai',check);
  }
}
