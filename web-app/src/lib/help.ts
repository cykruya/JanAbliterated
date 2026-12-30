import { getServiceHub } from '@/hooks/useServiceHub'

/**
 * Opens the offline manual (`jan-help.chm`, installed with the app).
 *
 * @param topic Page inside the manual, e.g. `/desktop/mcp.html`. Opens the
 *   start page when omitted.
 */
export const openHelp = (topic?: string): void => {
  getServiceHub()
    .core()
    .invoke('open_help', { topic })
    .catch((error) => console.error('Failed to open the help file:', error))
}
