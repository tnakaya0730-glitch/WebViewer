declare module '*.wasm?url' {
  const url: string;
  export default url;
}

declare module 'laz-perf/lib/node/index.js' {
  export const create: import('../workers/lazDecoder').LazModuleFactory;
}
