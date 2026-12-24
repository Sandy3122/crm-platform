// A text check the language library of the project (ES2023) has no name for: no half of a surrogate pair.
const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
export const wellFormed = (s: string): boolean => !LONE.test(s);
