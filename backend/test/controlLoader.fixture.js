export async function resolve(name, context, next) {
  if (name === 'serialport') return { url: new URL('./controlSerial.fixture.js', import.meta.url).href, shortCircuit: true };
  return next(name, context);
}
