export const projectIcons = [
  'hex', 'cube', 'globe', 'cloud', 'rocket', 'flask', 'db', 'cpu',
  'book', 'star', 'flame', 'moon', 'compass', 'gear', 'box', 'wave',
] as const;

export type ProjectIcon = (typeof projectIcons)[number];

export function isProjectIcon(value: string): value is ProjectIcon {
  return (projectIcons as readonly string[]).includes(value);
}
