import { studioProjectNumber } from '../../../src/lib/project-control/project-identity'
import { readConfirmedSpecs, readRowForSync, searchRowMetadata } from '../../../src/lib/project-control/sheets'
import { getBindingByProject } from '../../../src/lib/project-control/store'
import { workbookConfigFromEnv } from '../../../src/lib/project-control/types'

/** Only direct questions about this channel. Do not answer named projects,
 * variants or instructions like "with or without the X-frame" from defaults. */
export function specField(text: string): string | null {
  const match = text.trim().match(/^(?:what(?:'s| is| are)|show me) (?:the |our |this project's )?(?:project |delivery |animation )?(specs|frame rate|fps|dimensions|resolution|duration|audio requirements|file type)[?.!]*$/i)
  if (!match) return null
  const mapping: Record<string, string> = { specs: 'all', 'frame rate': 'Frame Rate', fps: 'Frame Rate', dimensions: 'Dimensions', resolution: 'Dimensions', duration: 'Duration', 'audio requirements': 'Audio Requirements', 'file type': 'Primary File Type' }
  return mapping[match[1].toLowerCase()]
}

export function specReply(number: string, field: string, values: Record<string, string> | null): string {
  const allowed = ['Dimensions','Frame Rate','Duration','Audio Requirements','Primary File Type']
  const rows = allowed.flatMap(key => {
    if (field !== 'all' && key !== field) return []
    const value = values?.[key]?.trim()
    if (!value || value.length > 160 || /[<>@\r\n]|https?:|\b(?:tbd|tbc|unknown)\b/i.test(value)) return []
    return [key + ': ' + value]
  })
  if (!rows.length) return `I can’t verify ${field === 'all' ? 'the specs' : 'the ' + field.toLowerCase()} for ${number}. Can you share the client’s requirements?`
  return [`Confirmed for ${number} · Production Control Center → Project Specs`, ...rows].join('\n')
}

export async function confirmedChannelSpecs(channel: string, project: { id: string; code: string | null }, field: string) {
  const number = studioProjectNumber(project.code)
  const config = workbookConfigFromEnv()
  if (!number || !config || !/^[CG][A-Z0-9]+$/.test(channel)) return null
  const binding = await getBindingByProject(project.id)
  if (!binding || binding.refresh_channel_id !== channel || binding.spreadsheet_id !== config.spreadsheetId ||
      binding.sheet_id !== config.sheetId || binding.sync_status !== 'synced') return null
  const match = await searchRowMetadata(config.spreadsheetId, project.id, config.sheetId)
  if (!match || match.metadataId !== binding.row_metadata_id) return null
  const row = await readRowForSync(config, match.rowIndex)
  if (row[0]?.formattedValue?.trim() !== number) return null
  return specReply(number, field, await readConfirmedSpecs(config, number))
}
