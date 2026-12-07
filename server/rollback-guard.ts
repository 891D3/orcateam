export function unchangedSinceImport(currentSignature: string|null, importedSignature: string|null): boolean {
  if (!currentSignature || !importedSignature) return false;
  return currentSignature === importedSignature;
}
