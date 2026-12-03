import { crc32, deflateSync, inflateSync } from 'node:zlib';

// Five rows of three pixels per digit, drawn at twice the size on the image.
const digits = [
  [7, 5, 5, 5, 7],
  [2, 6, 2, 2, 7],
  [7, 1, 7, 4, 7],
  [7, 1, 7, 1, 7],
  [5, 5, 7, 1, 1],
  [7, 4, 7, 1, 7],
  [7, 4, 7, 5, 7],
  [7, 1, 2, 2, 2],
  [7, 5, 7, 5, 7],
  [7, 5, 7, 1, 7],
];
const gridSpacing = 100;

function paeth(left: number, above: number, corner: number) {
  const estimate = left + above - corner;
  const leftError = Math.abs(estimate - left);
  const aboveError = Math.abs(estimate - above);
  const cornerError = Math.abs(estimate - corner);
  if (leftError <= aboveError && leftError <= cornerError) return left;
  return aboveError <= cornerError ? above : corner;
}

export function overlayBrowserScreenshotGrid(
  png: Buffer,
  { x: startX, y: startY }: { x: number; y: number },
) {
  // Chromium screenshots use non-interlaced 8-bit RGB (or RGBA) PNGs.
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const channels = png[25] === 2 ? 3 : 4;
  if (png[24] !== 8 || (png[25] !== 2 && png[25] !== 6) || png[28] !== 0)
    throw new Error('Unexpected browser screenshot PNG format');
  const chunks = [png.subarray(0, 33)];
  const compressed: Buffer[] = [];
  for (let cursor = 33; cursor < png.length;) {
    const length = png.readUInt32BE(cursor);
    const end = cursor + 12 + length;
    if (png.toString('ascii', cursor + 4, cursor + 8) === 'IDAT') {
      compressed.push(png.subarray(cursor + 8, end - 4));
    } else {
      chunks.push(png.subarray(cursor, end));
    }
    cursor = end;
  }
  const stride = width * channels + 1;
  const pixels = inflateSync(Buffer.concat(compressed), {
    maxOutputLength: stride * height,
  });
  for (let row = 0; row < height; row++) {
    const start = row * stride;
    const filter = pixels[start];
    pixels[start] = 0;
    if (filter === 0) continue;
    for (let column = 1; column < stride; column++) {
      const index = start + column;
      const left = column > channels ? pixels[index - channels]! : 0;
      const above = row ? pixels[index - stride]! : 0;
      const corner =
        row && column > channels ? pixels[index - stride - channels]! : 0;
      let predictor: number;
      switch (filter) {
        case 1:
          predictor = left;
          break;
        case 2:
          predictor = above;
          break;
        case 3:
          predictor = (left + above) >> 1;
          break;
        case 4:
          predictor = paeth(left, above, corner);
          break;
        default:
          throw new Error('Unexpected browser screenshot PNG filter');
      }
      pixels[index] = (pixels[index]! + predictor) & 255;
    }
  }

  const paint = (x: number, y: number, bright: boolean) => {
    if (x >= width || y >= height) return;
    const index = y * stride + 1 + x * channels;
    pixels[index] = bright ? 72 : 20;
    pixels[index + 1] = bright ? 230 : 34;
    pixels[index + 2] = bright ? 255 : 40;
    if (channels === 4) pixels[index + 3] = 255;
  };
  const label = (x: number, y: number, coordinate: number) => {
    const text = String(coordinate);
    const labelWidth = text.length * 8 + 2;
    x = Math.max(0, Math.min(x, width - labelWidth));
    y = Math.max(0, Math.min(y, height - 14));
    for (let row = 0; row < 14; row++)
      for (let column = 0; column < labelWidth; column++)
        paint(x + column, y + row, false);
    for (const digit of text) {
      const glyph = digits[Number(digit)]!;
      for (let row = 0; row < 10; row++)
        for (let column = 0; column < 6; column++)
          if (glyph[row >> 1]! & (4 >> (column >> 1)))
            paint(x + column + 2, y + row + 2, true);
      x += 8;
    }
  };
  const firstLine = (start: number) =>
    (gridSpacing - (start % gridSpacing)) % gridSpacing;
  const firstX = firstLine(startX);
  const firstY = firstLine(startY);
  for (let x = firstX; x < width; x += gridSpacing)
    for (let y = 0; y < height; y++) paint(x, y, y % 8 < 4);
  for (let y = firstY; y < height; y += gridSpacing)
    for (let x = 0; x < width; x++) paint(x, y, x % 8 < 4);
  for (let x = firstX; x < width; x += gridSpacing) label(x + 2, 2, startX + x);
  for (let y = firstY; y < height; y += gridSpacing)
    label(2, y + 16, startY + y);

  const data = deflateSync(pixels);
  const image = Buffer.allocUnsafe(12 + data.length);
  image.writeUInt32BE(data.length);
  image.write('IDAT', 4, 'ascii');
  data.copy(image, 8);
  image.writeUInt32BE(crc32(image.subarray(4, -4)), image.length - 4);
  chunks.splice(-1, 0, image);
  return Buffer.concat(chunks);
}
