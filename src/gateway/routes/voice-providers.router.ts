import { Router } from 'express';
import { getConfig } from '../../config/config';
import { getVault } from '../../security/vault';
import { getVoiceProviderRegistry, normalizeCustomVoiceProvider } from '../voice/voice-provider-registry';
import { randomUUID } from 'node:crypto';
import { ownerSurfaceState, secureInputTransportAllowed } from './secure-access.router';
import { requireAccountAccess } from './account.router';
import { canWriteTranscriptionChoice, readTranscriptionChoice } from '../voice/transcription-choice';
import { chatVoiceEnabled } from './chat/voice/chat-work';
import { checkedSpokenRoute, spokenModels } from '../voice/work-route';

export const router = Router();

function record(value: unknown): Record<string, any> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {};
}

router.get('/api/voice/work-route', requireAccountAccess, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!chatVoiceEnabled) { res.json({ enabled: false }); return; }
  const pref = (getConfig().getConfig() as any).voice?.spokenWork;
  res.json({ enabled: true, canChange: ownerSurfaceState(req).canApprove,
    revision: pref?.revision ?? null, route: pref?.route ?? null, models: spokenModels() });
});
router.put('/api/voice/work-route', requireAccountAccess, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!chatVoiceEnabled || !secureInputTransportAllowed(req) || !ownerSurfaceState(req).canApprove) {
    res.status(403).json({ error: 'Use the desktop app or a paired owner device.' }); return;
  }
  const manager = getConfig();
  const voice = record((manager.getConfig() as any).voice);
  const previous = voice.spokenWork ?? null;
  if (req.body?.expectedRevision !== (previous?.revision ?? null)) {
    res.status(409).json({ error: 'Voice settings changed. Reopen them before saving.' }); return;
  }
  let route;
  try { route = req.body.route === null ? null : checkedSpokenRoute(req.body.route); }
  catch { res.status(400).json({ error: 'Select an available model, reasoning and speed.' }); return; }
  // updateConfig deep-merges objects. Explicit null clears the previous model's optional fields.
  const spokenWork = { revision: randomUUID(), route: route && { ...route,
    reasoningEffort: route.reasoningEffort ?? null, accountId: route.accountId ?? null,
  } };
  try {
    manager.updateConfig({ voice: { ...voice, spokenWork } } as any);
    if ((manager.getConfig() as any).voice?.spokenWork?.revision !== spokenWork.revision) throw Error('not saved');
    res.json(spokenWork);
  } catch {
    try { manager.updateConfig({ voice: { ...voice, spokenWork: previous } } as any); } catch {}
    res.status(500).json({ error: 'Could not confirm the spoken model. Reopen Voice settings.' });
  }
});

router.get('/api/voice/transcription-choice', requireAccountAccess, (req,res) => {
  res.setHeader('Cache-Control','no-store');
  const value=readTranscriptionChoice((getConfig().getConfig() as any).voice?.transcriptionChoice);
  const canGrant=secureInputTransportAllowed(req) && ownerSurfaceState(req).canApprove;
  res.json({choice:value,canChange:canGrant,canGrant,canRevoke:value?.mode==='auto'});
});
router.put('/api/voice/transcription-choice', requireAccountAccess, (req,res) => {
  res.setHeader('Cache-Control','no-store');
  const canGrant=secureInputTransportAllowed(req) && ownerSurfaceState(req).canApprove;
  const body=record(req.body);
  if (!['openai','xai','auto','unset'].includes(body.mode) || (body.mode==='auto' && body.allowSecondProvider!==true)) {
    res.status(400).json({error:'Select a provider and explicitly confirm Auto if needed.'}); return;
  }
  try {
    const manager=getConfig(); const voice=record((manager.getConfig() as any).voice);
    const prior=readTranscriptionChoice(voice.transcriptionChoice);
    if (!canWriteTranscriptionChoice(canGrant,prior?.mode,body.mode)) { res.status(403).json({error:'Use the desktop app or a paired owner device.'}); return; }
    if (body.expectedRevision!==(prior?.revision ?? null)) { res.status(409).json({error:'The choice changed. Reopen Voice settings.'}); return; }
    const choice=body.mode==='unset'?null:{version:1,mode:body.mode,revision:randomUUID()};
    try { manager.updateConfig({voice:{...voice,transcriptionChoice:choice}} as any); }
    catch (error) {
      // Both managers update memory before writing. Never leave a failed opt-in active.
      try { manager.updateConfig({voice:{...voice,transcriptionChoice:null}} as any); } catch {}
      throw error;
    }
    const stored=readTranscriptionChoice((manager.getConfig() as any).voice?.transcriptionChoice);
    if (stored?.revision!==choice?.revision) throw Error('not saved');
    res.json({choice:stored,canChange:canGrant,canGrant,canRevoke:stored?.mode==='auto'});
  } catch { res.status(500).json({error:'Could not confirm transcription preference. Reopen Voice settings.'}); }
});

router.get('/api/voice/providers', (_req, res) => {
  try { res.json(getVoiceProviderRegistry(getConfig().getConfig())); }
  catch (error: any) { res.status(500).json({ error: error?.message || 'Unable to list voice providers' }); }
});

router.put('/api/voice/defaults', (req, res) => {
  try {
    const manager = getConfig();
    const current = manager.getConfig() as any;
    const registry = getVoiceProviderRegistry(current);
    const body = record(req.body);
    const providerId = String(body.provider || body.providerId || '').trim();
    const provider = registry.providers.find((candidate) => candidate.id === providerId && candidate.connected);
    if (!provider) { res.status(400).json({ error: 'provider must identify a connected voice provider' }); return; }
    const model = body.model === undefined ? provider.defaultModel : String(body.model).trim().slice(0, 160);
    if (!provider.models.some((candidate: any) => candidate.id === model)) { res.status(400).json({ error: 'model is not offered by the selected provider' }); return; }
    const voice = body.voice === undefined || body.voice === null ? provider.defaultVoice : String(body.voice).trim().slice(0, 80);
    if (voice && !provider.voices.includes(voice)) { res.status(400).json({ error: 'voice is not offered by the selected provider' }); return; }
    const listenMode = body.listenMode === undefined ? registry.defaults.listenMode : String(body.listenMode).trim().slice(0, 40);
    if (!['push_to_talk', 'always_listening'].includes(listenMode)) { res.status(400).json({ error: 'listenMode must be push_to_talk or always_listening' }); return; }
    manager.updateConfig({ voice: { ...record(current.voice), defaults: { provider: providerId, model, voice, listenMode } } } as any);
    res.json(getVoiceProviderRegistry(manager.getConfig()));
  } catch (error: any) { res.status(400).json({ error: error?.message || 'Unable to save voice defaults' }); }
});

router.post('/api/voice/providers/custom', (req, res) => {
  try {
    const manager = getConfig();
    const current = manager.getConfig() as any;
    const incoming = record(req.body);
    const requestedId = `custom:${String(incoming.slug || incoming.id || String(incoming.label || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')).trim().replace(/^custom:/, '').toLowerCase()}`;
    const existing = record(record(current.voice).providers)[requestedId];
    const normalized = normalizeCustomVoiceProvider({ ...incoming, apiKeyRef: existing?.apiKeyRef });
    const vaultKey = `voice.providers.${normalized.id.slice(7)}.apiKey`;
    const apiKeyRef = normalized.apiKey ? `vault:${vaultKey}` : String(normalized.value.apiKeyRef);
    if (normalized.apiKey) getVault(getConfig().getConfigDir()).set(vaultKey, normalized.apiKey, 'voice:custom-provider');
    if (!apiKeyRef.startsWith('vault:')) throw new Error('apiKeyRef must be a vault reference');
    const providers = { ...record(record(current.voice).providers), [normalized.id]: { ...normalized.value, apiKeyRef } };
    manager.updateConfig({ voice: { ...record(current.voice), providers } } as any);
    res.status(existing ? 200 : 201).json({ provider: getVoiceProviderRegistry(manager.getConfig()).providers.find((provider) => provider.id === normalized.id) });
  } catch (error: any) { res.status(400).json({ error: error?.message || 'Unable to save custom voice provider' }); }
});

router.delete('/api/voice/providers/custom/:id', (req, res) => {
  try {
    const id = `custom:${String(req.params.id || '').trim().replace(/^custom:/, '')}`;
    const manager = getConfig();
    const current = manager.getConfig() as any;
    const providers = { ...record(record(current.voice).providers) };
    const existing = record(providers[id]);
    if (!Object.keys(existing).length) { res.status(404).json({ error: 'Custom voice provider not found' }); return; }
    const ref = String(existing.apiKeyRef || '');
    if (ref.startsWith('vault:')) getVault(getConfig().getConfigDir()).delete(ref.slice(6), 'voice:custom-provider');
    delete providers[id];
    // updateConfig deep-merges records, so remove from the live record first.
    if (current.voice?.providers) delete current.voice.providers[id];
    manager.updateConfig({ voice: { ...record(current.voice), providers } } as any);
    res.json({ success: true, id });
  } catch (error: any) { res.status(400).json({ error: error?.message || 'Unable to delete custom voice provider' }); }
});
