/** Input rules for schedule attachments, shared by every route, tool and runner that accepts them. */

export function normalizeScheduleSkillIds(value: any): string[] {
  return Array.from(new Set(
    (Array.isArray(value) ? value : [])
      .map((id: any) => String(id || '').trim())
      .filter(Boolean)
  ));
}
