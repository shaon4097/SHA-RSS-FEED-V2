// Conditions, guards and actions used by the builder transition table (config/builderTable.ts).

import type { BuildCtx, FeedFormat, XmlNode } from "./types.js";
import { settings } from "../config/settings.js";

const FORMATS: Readonly<Record<string, FeedFormat>> = settings.parser.formats;
const ITEM_TAGS = new Set(settings.parser.itemTags);

const tagName = (c: BuildCtx): string => ("name" in c.token ? c.token.name : "");
const textValue = (c: BuildCtx): string => ("value" in c.token ? c.token.value : "");

// ---------- conditions / guards ----------

export const isFeedRoot = (c: BuildCtx): boolean => Object.hasOwn(FORMATS, tagName(c).toLowerCase());
export const isItemTag = (c: BuildCtx): boolean => ITEM_TAGS.has(tagName(c));
export const isTitleTag = (c: BuildCtx): boolean => tagName(c) === "title";
/** Only the first <title> outside items is the feed's own title. */
export const isFirstTitle = (c: BuildCtx): boolean => isTitleTag(c) && !c.title;
export const inTitle = (c: BuildCtx): boolean => c.inTitle;
export const hasParentField = (c: BuildCtx): boolean => c.stack.length > 1;

// ---------- actions ----------

export const setFormat = (c: BuildCtx): void => {
  // The XML root name determines whether this document is RSS, Atom, or RSS 1.0.
  c.format = FORMATS[tagName(c).toLowerCase()] ?? null;
};

export const titleOn = (c: BuildCtx): void => {
  c.inTitle = true;
};

export const titleOff = (c: BuildCtx): void => {
  c.inTitle = false;
};

export const appendTitle = (c: BuildCtx): void => {
  c.title += textValue(c);
};

export const startItem = (c: BuildCtx): void => {
  // Start collecting fields for a new RSS item or Atom entry.
  c.item = [];
};

export const pushItem = (c: BuildCtx): void => {
  // Save the completed item and clear the active item before parsing channel-level content.
  if (c.item) c.items.push(c.item);
  c.item = null;
};

/** Adds the field to the item's flat list and to its parent field's children. */
export const openField = (c: BuildCtx): void => {
  // Keep each node in document order and link it to its parent for nested XML elements.
  const node: XmlNode = {
    name: tagName(c),
    attrs: c.token.type === "open" ? c.token.attrs : {},
    text: "",
    children: [],
  };
  c.stack.at(-1)?.children.push(node);
  c.item?.push(node);
  c.stack.push(node);
};

export const closeField = (c: BuildCtx): void => {
  // The matching close tag finishes the innermost currently open field.
  c.stack.pop();
};

export const appendFieldText = (c: BuildCtx): void => {
  // Text and CDATA belong to the innermost open field.
  const current = c.stack.at(-1);
  if (current) current.text += textValue(c);
};
