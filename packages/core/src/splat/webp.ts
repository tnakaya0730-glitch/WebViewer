import { SceneAssetError } from '../scene/assetError';
import { imageDimensions } from '../scene/imageDimensions';

export interface RgbaImage { width: number; height: number; rgba: Uint8Array<ArrayBuffer> }
export type DecodedWebp = RgbaImage & { backend: 'webgl2' | 'imageDecoder' };
export type WebpDecoder = (blob: Blob, width: number, height: number) => Promise<RgbaImage>;

let gl: WebGL2RenderingContext | null | undefined;

export async function decodeWebpRgba(blob: Blob, width?: number, height?: number): Promise<DecodedWebp> {
  const dimensions = width === undefined || height === undefined
    ? imageDimensions(new Uint8Array(await blob.arrayBuffer()), 'image/webp')
    : [width, height] as const;
  [width, height] = dimensions;
  const rgba = new Uint8Array(width * height * 4);
  if (gl === undefined || gl?.isContextLost()) {
    try { gl = typeof OffscreenCanvas === 'undefined' ? null : new OffscreenCanvas(1, 1).getContext('webgl2'); }
    catch { gl = null; }
  }
  const context = gl;
  if (context && !context.isContextLost() && width <= context.getParameter(context.MAX_TEXTURE_SIZE) &&
      height <= context.getParameter(context.MAX_TEXTURE_SIZE)) {
    const texture = context.createTexture();
    const framebuffer = context.createFramebuffer();
    try {
      context.bindTexture(context.TEXTURE_2D, texture);
      context.pixelStorei(context.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);
      context.pixelStorei(context.UNPACK_COLORSPACE_CONVERSION_WEBGL, context.NONE);
      const image = await createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
      try {
        if (image.width !== width || image.height !== height) throw new SceneAssetError('bad_header', 'WebP dimensions disagree.');
        context.bindTexture(context.TEXTURE_2D, texture);
        context.texImage2D(context.TEXTURE_2D, 0, context.RGBA8, context.RGBA, context.UNSIGNED_BYTE, image);
      } finally {
        image.close();
      }
      context.bindFramebuffer(context.FRAMEBUFFER, framebuffer);
      context.framebufferTexture2D(context.FRAMEBUFFER, context.COLOR_ATTACHMENT0, context.TEXTURE_2D, texture, 0);
      if (context.checkFramebufferStatus(context.FRAMEBUFFER) === context.FRAMEBUFFER_COMPLETE) {
        context.readPixels(0, 0, width, height, context.RGBA, context.UNSIGNED_BYTE, rgba);
        if (context.getError() === context.NO_ERROR) return { width, height, rgba, backend: 'webgl2' };
      }
    } finally {
      context.deleteFramebuffer(framebuffer);
      context.deleteTexture(texture);
    }
  }
  if (typeof ImageDecoder !== 'undefined') {
    const options: ImageDecoderInit & { premultiplyAlpha: 'none' } = {
      type: 'image/webp', data: await blob.arrayBuffer(), colorSpaceConversion: 'none', premultiplyAlpha: 'none',
    };
    const decoder = new ImageDecoder(options);
    try {
      const { image } = await decoder.decode();
      try {
        if (image.displayWidth !== width || image.displayHeight !== height) throw new SceneAssetError('bad_header', 'WebP dimensions disagree.');
        // Some browsers premultiply during decode and round RGB when copying low-alpha pixels.
        await image.copyTo(rgba, { format: 'RGBA', layout: [{ offset: 0, stride: width * 4 }] });
        return { width, height, rgba, backend: 'imageDecoder' };
      } finally {
        image.close();
      }
    } finally {
      decoder.close();
    }
  }
  throw new SceneAssetError('decoder_unavailable', 'SOG requires WebGL2 or ImageDecoder for lossless WebP decoding.');
}
