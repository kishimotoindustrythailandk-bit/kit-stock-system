// Only the known customer transition; never strip arbitrary revisions.
export function customerPartBase(code: string) {
  return /^([A-Z0-9]{11})(?:-F|-1)?$/.exec(code)?.[1];
}
