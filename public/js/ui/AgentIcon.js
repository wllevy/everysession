import { html } from '../../vendor/preact-htm.mjs';
import { agentDetails } from '../agents.js';

export function AgentIcon({ agent }) {
  const { icon, short, hue } = agentDetails(agent);
  return html`<span
    class=${'agent-emblem' + (icon ? ' brand-emblem' : '')}
    aria-hidden="true"
    style=${{
      '--agent-hue': hue,
      ...(icon && {
        '--agent-icon': 'url("' + new URL('../../icons/' + icon, import.meta.url).pathname + '")',
      }),
    }}
    >${icon ? '' : short}</span
  >`;
}
