/** 助理形象（ADR-0147 修订第 8 节）：自带形象的 SVG，或用户上传的图片。 */
import { useEffect, useId, useState } from "react";
import type { AssistantAvatar, AssistantFigure as Figure } from "@nocturne/core/protocol";
import type { RpcRuntime } from "@nocturne/rpc/client";

import { drawFigure, figureOf, lookOf, type AssistantMood, type Look } from "./assistant-avatar";

export function FigureSvg({
  figure,
  look,
  mood = "idle",
  size,
}: {
  figure: Figure;
  look: Look;
  mood?: AssistantMood | undefined;
  size: number;
}) {
  // useId 含冒号，不能直接放进 url(#…)
  const id = `av${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  return (
    <svg
      key={mood}
      className="assistant-figure"
      width={size}
      height={size}
      viewBox="0 0 100 100"
      overflow="visible"
      aria-hidden="true"
      data-figure={figure}
      data-mood={mood}
      dangerouslySetInnerHTML={{ __html: drawFigure(figure, look, mood, id) }}
    />
  );
}

export function AssistantFigure({
  avatar,
  image,
  mood,
  size,
}: {
  avatar: AssistantAvatar | undefined;
  /** 上传图片的 data URL；还没读到时先不画 */
  image: string | undefined;
  mood?: AssistantMood | undefined;
  size: number;
}) {
  const figure = figureOf(avatar);
  if (figure !== undefined)
    return <FigureSvg figure={figure} look={lookOf(avatar, figure)} mood={mood} size={size} />;
  return image === undefined ? (
    <span className="assistant-photo" style={{ width: size, height: size }} />
  ) : (
    <img className="assistant-photo" src={image} alt="" width={size} height={size} />
  );
}

/** 上传的图片；文件名是内容哈希，变了才重读 */
export function useAssistantImage(
  api: Pick<RpcRuntime, "readAssistantImage"> | undefined,
  id: string | undefined,
  name: string | undefined,
): string | undefined {
  const [image, setImage] = useState<{ name: string; url: string }>();
  useEffect(() => {
    if (api === undefined || id === undefined || name === undefined) return;
    let alive = true;
    api
      .readAssistantImage(id)
      .then((result) => {
        if (alive && result !== null)
          setImage({ name, url: `data:${result.mimeType};base64,${result.data}` });
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [api, id, name]);
  return image !== undefined && image.name === name ? image.url : undefined;
}
