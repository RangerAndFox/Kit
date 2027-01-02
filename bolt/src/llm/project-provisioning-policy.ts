/** Full projects are created only by the confirmed, durable Project Control flow. */
export function isLegacyProjectProvision(agentId: string, action: string): boolean {
  return action === 'provision' && ['slack', 'frameio', 'harvest', 'dropbox'].includes(agentId)
}

/** Hours are always confirmed on a card first, so a specialist never writes them to Harvest. */
export function isUnconfirmedHours(agentId: string, action: string): boolean {
  return agentId === 'harvest' && action === 'log_time'
}

export const HOURS_CARD_REQUIRED = 'Nothing was logged. Hours are logged only after the person confirms them on a card in their Kit DM. In a DM use log_hours. In a channel, ask them to DM Kit their hours.'

export const PROJECT_INTAKE_REQUIRED = 'Full project creation is available only through Kit’s current New Project form in a private DM. Ask the user to DM Kit with a request such as “make a new project”, then complete and submit the form. Natural wording is supported; an exact phrase or slash command is not required. Never create project services separately or collect the retired four-field intake in chat.'
