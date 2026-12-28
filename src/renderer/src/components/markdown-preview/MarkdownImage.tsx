import { useEffect, useState, type ComponentProps } from "react";
import { defaultUrlTransform, type UrlTransform } from "react-markdown";
import { SHARE_MAX_PAGE_BYTES } from "@shared/share";
import { shareAssetType } from "@shared/share-assets";
import { pathToFileUrl } from "../../lib/pathToFileUrl";
import { shareWorkspaceRoots } from "../share/offer-store";
import { allowedRootsFor, dirnameOf, isAbsoluteFsPath, resolveFrom } from "../share/paths";

// react-markdown filters URLs again after rehype-sanitize. Only restore
// inline raster images, never data URLs on links or other elements.
export const previewUrlTransform: UrlTransform = (url, key, node) => {
  if (node.tagName === "img" && key === "src" && /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp);base64,/i.test(url)) {
    return url;
  }
  return defaultUrlTransform(url);
};

function localImagePath(src: string, documentPath: string): string | null {
  if (!isAbsoluteFsPath(documentPath) || /^(?:[a-z][a-z0-9+.-]*:|[/\\]{2}|[?#])/i.test(src)) return null;
  try {
    const name = decodeURIComponent(src.split(/[?#]/, 1)[0]);
    return resolveFrom(dirnameOf(documentPath), name);
  } catch {
    return null;
  }
}

type ImageProps = ComponentProps<"img"> & { documentPath: string; node?: unknown };

export function MarkdownImage({ documentPath, src, alt, node: _node, ...props }: ImageProps) {
  const path = src ? localImagePath(src, documentPath) : null;
  const type = path ? shareAssetType(path) : null;
  const mime = type?.kind === "image" ? type.mime : null;
  const [image, setImage] = useState<string>();
  const [missing, setMissing] = useState(false);
  const direct = window.location.protocol === "file:";

  // Chromium blocks file: subresources in the HTTP development window.
  // The local asset reader checks real paths and size without publishing.
  useEffect(() => {
    if (direct || !path || !mime) return;
    let disposed = false;
    let url: string | undefined;
    void window.spark.share
      .readAsset({
        path,
        roots: allowedRootsFor(documentPath, shareWorkspaceRoots()),
        kinds: ["image"],
        maxBytes: SHARE_MAX_PAGE_BYTES,
      })
      .then((result) => {
        if (disposed) return;
        if (!result.ok) return setMissing(true);
        url = URL.createObjectURL(new Blob([result.bytes as BlobPart], { type: mime }));
        setImage(url);
      })
      .catch(() => { if (!disposed) setMissing(true); });
    return () => {
      disposed = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [direct, documentPath, path, mime]);

  // Never send an unresolved document path to the development server.
  let source = src && /^(?:https?:|data:|\/\/)/i.test(src) ? src : undefined;
  if (path) source = direct ? pathToFileUrl(path) : image;
  if (missing) return <span className="spark-markdown__missing">Cannot show image: {alt || src}</span>;
  return <img {...props} src={source} alt={alt ?? ""} onError={() => setMissing(true)} />;
}
