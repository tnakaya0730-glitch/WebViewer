import { decodeWebpRgba } from '/src/splat/webp.ts';
import { loadSog } from '/src/splat/sogLoader.ts';
import { loadSplatFile } from '/src/splat/loaders.ts';

self.onmessage = async ({ data }) => {
  try {
    if (data.kind === 'parity') {
      const backends = new Set();
      const decode = async (...args) => {
        const image = await decodeWebpRgba(...args);
        backends.add(image.backend);
        return image;
      };
      const [sog, ply] = await Promise.all([
        loadSog({ blob: data.sog }, 'example.sog', undefined, decode),
        loadSplatFile('equivalent.ply', data.ply),
      ]);
      self.postMessage({ sog, ply, backends: [...backends] },
        [sog.a.buffer, sog.b.buffer, sog.c.buffer, ply.a.buffer, ply.b.buffer, ply.c.buffer]);
    } else {
      if (data.fallback) self.OffscreenCanvas = undefined;
      const image = await decodeWebpRgba(data.blob);
      self.postMessage(image, [image.rgba.buffer]);
    }
  } catch (error) {
    self.postMessage({ error: String(error) });
  }
};
