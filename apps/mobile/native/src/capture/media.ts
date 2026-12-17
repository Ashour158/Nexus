import { Directory, File, Paths } from 'expo-file-system';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import { MAX_FILE_BYTES } from '../sync';

export interface Media {
  uri: string;
  fileSize: number;
  mimeType: 'image/jpeg' | 'audio/mp4';
}

export async function clearTemp(uri?: string) {
  if (!uri || !uri.startsWith(Paths.cache.uri.replace(/\/$/, '') + '/')) return;
  try {
    const file = new File(uri);
    if (file.exists) await file.delete();
  } catch {
    // Expo can already have evicted a cached camera or recorder file.
  }
}

export function checkSize(uri: string): number {
  const size = new File(uri).size;
  if (!size || size < 1) throw Error('Could not read the capture. Please try again.');
  if (size > MAX_FILE_BYTES) throw Error('This file is too large. Please make a smaller capture.');
  return size;
}

/** Re-encode to strip camera metadata, preserve proportions and fit the sync envelope. */
export async function preparePhoto(asset: { uri: string; width: number; height: number }): Promise<Media> {
  const context = ImageManipulator.manipulate(asset.uri);
  try {
    for (const longest of [1440, 1024, 720]) {
      if (Math.max(asset.width, asset.height) > longest) {
        context.resize(asset.width >= asset.height ? { width: longest, height: null } : { height: longest, width: null });
      }
      const image = await context.renderAsync();
      try {
        const output = await image.saveAsync({ format: SaveFormat.JPEG, compress: 0.77 });
        const size = new File(output.uri).size;
        if (size > 0 && size <= MAX_FILE_BYTES) {
          return { uri: output.uri, fileSize: size, mimeType: 'image/jpeg' };
        }
        await clearTemp(output.uri);
      } finally { image.release(); }
    }
    throw Error('Could not fit this photo in the offline queue. Try another picture.');
  } finally {
    context.release();
    await clearTemp(asset.uri);
  }
}

export async function persistMedia(id: string, media: Media) {
  const directory = new Directory(Paths.document, 'field-captures');
  await directory.create({ intermediates: true, idempotent: true });
  const fileName = id + (media.mimeType === 'image/jpeg' ? '.jpg' : '.m4a');
  const destination = new File(directory, fileName);
  const source = new File(media.uri);
  if (destination.exists) throw Error('Duplicate local file. Try saving again.');
  try {
    await source.copy(destination);
    const size = checkSize(destination.uri);
    if (size !== media.fileSize) throw Error('The file was not copied completely. Try saving again.');
    return { fileName, mimeType: media.mimeType, fileSize: size, uri: destination.uri };
  } catch (error) {
    if (destination.exists) await destination.delete();
    throw error;
  }
}
