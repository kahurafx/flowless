"use client";

import { Popup, type Map as MapLibreMap } from "maplibre-gl";
import { useEffect, useRef, useState, type RefObject } from "react";
import type { LatLng } from "./geojson";

/**
 * A MapLibre popup anchored at `anchor`, returned as the empty element to render into. The content is
 * drawn with `createPortal` from the map's own React tree (so it shares context, dialogs and fresh
 * data) rather than a second React root. `onClose` runs only when the person closes the popup, not
 * when it is replaced or removed here. A style change flips `ready`, which recreates the popup.
 */
export function useAssetPopup(mapRef: RefObject<MapLibreMap | null>, ready: boolean, anchor: (LatLng & { key: string }) | null, onClose: () => void): HTMLElement | null {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const closeRef = useRef(onClose);
  useEffect(() => {
    closeRef.current = onClose;
  });
  const key = anchor?.key ?? null;
  const lat = anchor?.lat;
  const lng = anchor?.lng;

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready || key === null || lat === undefined || lng === undefined) return;
    const node = document.createElement("div");
    const popup = new Popup({ closeButton: true, closeOnClick: false, maxWidth: "none", offset: 12 }).setLngLat([lng, lat]).setDOMContent(node).addTo(map);
    const closed = () => closeRef.current();
    popup.on("close", closed);
    setElement(node);
    return () => {
      popup.off("close", closed);
      popup.remove();
      setElement(null);
    };
  }, [mapRef, ready, key, lat, lng]);

  return key === null ? null : element;
}
