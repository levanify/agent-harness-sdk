/** As the generator that programs know: nothing happens before the first `next`, and a `break` ends it. */
export function generatorOf<A>(events: AsyncIterable<A>): AsyncGenerator<A> {
  const all = events[Symbol.asyncIterator]();
  const end = () => Promise.resolve(all.return?.());
  const generator: AsyncGenerator<A> = {
    next: () => all.next(),
    return: (value) => end().then(() => ({ done: true, value })),
    throw: (error) => end().then(() => Promise.reject(error)),
    [Symbol.asyncIterator]: () => generator,
    [Symbol.asyncDispose]: () => end().then(() => {}),
  };
  return generator;
}
