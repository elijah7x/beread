/** Display name without the file extension, as Obsidian shows notes. Dotfiles keep their name. */
export function displayFileName(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}
