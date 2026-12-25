// Replay the tutorial, redo onboarding and the onboarding dev test.
import { requestMobileTutorialReplay } from '../../settings-return.js';
import { startRedoOnboardingFlow } from '../../onboarding/redo-onboarding.js';
import { showTutorial } from '../../onboarding/tutorial-overlay.js';
import { keepSettingsDraft } from '../../settings/settings-kit.js';
import { setSettingsStatus } from './settings-icons.js';
import { closeSettings } from './settings-tabs.js';

async function replayOnboardingTutorial() {
  if (keepSettingsDraft()) return;
  const statusEl = document.getElementById('settings-onboarding-status');
  setSettingsStatus(statusEl, 'info', 'Opening tutorial...');
  try {
    // Phone Settings handoff: closing navigates back to the phone app, so the
    // tour runs there (phone controls) instead of in this leaving document.
    if (requestMobileTutorialReplay(window.location, window)) {
      closeSettings();
      return;
    }
    closeSettings();
    await showTutorial();
  } catch (err) {
    setSettingsStatus(statusEl, 'error', `Could not replay tutorial: ${err.message}`);
  }
}

async function runOnboardingDevTest() {
  if (keepSettingsDraft()) return;
  const statusEl = document.getElementById('settings-onboarding-status');
  setSettingsStatus(statusEl, 'info', 'Opening onboarding dev test...');
  try {
    closeSettings();
    await window.OnboardingController?.runIfNeeded?.({ devTest: true, skipMigration: true });
  } catch (err) {
    setSettingsStatus(statusEl, 'error', `Could not run dev test: ${err.message}`);
  }
}

function redoOnboardingFromSettings() {
  if (keepSettingsDraft()) return;
  closeSettings();
  startRedoOnboardingFlow();
}
window.redoOnboardingFromSettings = redoOnboardingFromSettings;
window.replayOnboardingTutorial = replayOnboardingTutorial;
window.runOnboardingDevTest = runOnboardingDevTest;
