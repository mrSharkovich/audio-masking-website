import { useLayoutEffect, useState } from 'react';

export function useObjectUrl(blob: Blob | null, version = 0): string | undefined {
  const [resource, setResource] = useState<{ blob: Blob; version: number; url: string } | null>(null);
  useLayoutEffect(() => {
    if (!blob) {
      setResource(null);
      return;
    }
    const url = URL.createObjectURL(blob);
    setResource({ blob, version, url });
    return () => URL.revokeObjectURL(url);
  }, [blob, version]);
  return resource?.blob === blob && resource.version === version ? resource.url : undefined;
}
