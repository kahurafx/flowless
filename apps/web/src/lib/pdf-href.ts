/** The same PDF route as a saved file (`Content-Disposition: attachment`) instead of an opened one. */
export const downloadHref = (href: string): string => `${href}${href.includes("?") ? "&" : "?"}download=1`;
