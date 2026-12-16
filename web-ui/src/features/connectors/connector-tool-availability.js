// Connector tools that stay registered but cannot run with the grant
// Prometheus requests. Their handlers return a clear "unavailable" error
// instead of calling the provider, so the Plugins UI (desktop and mobile)
// must not advertise them as something connecting will unlock.
//
// connector_slack_search: Slack's search.messages needs a *user* token with
// search:read. Slack connects with a bot token only (PR #1230), so the tool
// is kept registered for a clear error and never offered as unlockable.
// Keep the reason text in sync with SLACK_SEARCH_UNAVAILABLE in
// src/integrations/connectors/slack.ts.
export const UNAVAILABLE_CONNECTOR_TOOLS = Object.freeze({
  connector_slack_search: 'Slack message search needs a user token, which Prometheus does not request yet.',
});

/** Reason a registered tool is unavailable, or '' when it can run once connected. */
export function unavailableConnectorToolReason(tool) {
  const name = String(tool || '').trim();
  return Object.prototype.hasOwnProperty.call(UNAVAILABLE_CONNECTOR_TOOLS, name) ? UNAVAILABLE_CONNECTOR_TOOLS[name] : '';
}

/**
 * Split a connector's registered tools into what connecting unlocks and what
 * stays unavailable. This is the display data behind the desktop
 * "AI Tools (connect to unlock)" list and the mobile plugin sheet tool count.
 */
export function connectorToolDisplay(tools) {
  const names = [...new Set((Array.isArray(tools) ? tools : []).map((tool) => String(tool || '').trim()).filter(Boolean))];
  const unlockable = [];
  const unavailable = [];
  for (const tool of names) {
    const reason = unavailableConnectorToolReason(tool);
    if (reason) unavailable.push({ tool, reason });
    else unlockable.push(tool);
  }
  return { unlockable, unavailable };
}
