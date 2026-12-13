/**
 * Image helpers. Only browser screenshots go to the model inline; Anthropic
 * rejects images whose base64 data exceeds 5MB or with a side over 8000px.
 */

export const MAX_IMAGE_B64 = 5_000_000;
export const MAX_IMAGE_SIDE = 8000;

export const b64Length = (bytes: number) => 4 * Math.ceil(bytes / 3);

/** Width and height from a PNG, JPEG, GIF or WebP header; undefined if unknown. */
export function imageSize(b: Buffer): { width: number; height: number } | undefined {
	try {
		if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47 && b.toString("latin1", 12, 16) === "IHDR") {
			return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
		}
		if (b.length >= 10 && b.toString("latin1", 0, 4) === "GIF8") {
			return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
		}
		if (b.length >= 30 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") {
			const chunk = b.toString("latin1", 12, 16);
			if (chunk === "VP8 ") return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
			if (chunk === "VP8L") {
				const bits = b.readUInt32LE(21);
				return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
			}
			if (chunk === "VP8X") return { width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1 };
			return undefined;
		}
		if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
			let i = 2;
			while (i + 9 < b.length) {
				if (b[i] !== 0xff) return undefined;
				const marker = b[i + 1];
				if (marker === 0xff) {
					i++; // fill byte
					continue;
				}
				if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
					i += 2; // no length
					continue;
				}
				// SOFn frames (not DHT C4, JPG C8, DAC CC) hold the size.
				if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
					return { width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
				}
				i += 2 + b.readUInt16BE(i + 2);
			}
		}
	} catch {
		/* truncated header */
	}
	return undefined;
}
