/** Pure, so server components can use it (`use-position.ts` is a client module). */
export const formatPosition = (p: { latitude: number; longitude: number }) => `${p.latitude.toFixed(5)}, ${p.longitude.toFixed(5)}`;
