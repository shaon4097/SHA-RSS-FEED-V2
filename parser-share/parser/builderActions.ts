// Conditions, guards and actions used by the builder transition table (config/feedBuilderTransitionTable.ts).

import type { FeedBuilderContext, XmlNode } from "./types";
import { settings } from "../settings";

const FORMATS = settings.parser.formats;
const ITEM_TAGS = new Set(settings.parser.itemTags);

const tagName = (c: FeedBuilderContext): string => ("name" in c.token ? c.token.name : "");
const textValue = (c: FeedBuilderContext): string => ("value" in c.token ? c.token.value : "");

// ---------- conditions / guards ----------

export const isFeedRoot = (c: FeedBuilderContext): boolean => Object.hasOwn(FORMATS, tagName(c).toLowerCase());
export const isItemTag = (c: FeedBuilderContext): boolean => ITEM_TAGS.has(tagName(c));
export const isTitleTag = (c: FeedBuilderContext): boolean => tagName(c) === "title";
/** Only the first <title> outside items is the feed's own title. */
export const isFirstTitle = (c: FeedBuilderContext): boolean => isTitleTag(c) && !c.title;
export const inTitle = (c: FeedBuilderContext): boolean => c.inTitle;
export const hasParentField = (c: FeedBuilderContext): boolean => c.stack.length > 1;

// ---------- actions ----------

export const setFormat = (c: FeedBuilderContext): void => {
  c.format = FORMATS[tagName(c).toLowerCase()];
};

export const titleOn = (c: FeedBuilderContext): void => {
  c.inTitle = true;
};

export const titleOff = (c: FeedBuilderContext): void => {
  c.inTitle = false;
};

export const appendTitle = (c: FeedBuilderContext): void => {
  c.title += textValue(c);
};

export const startItem = (c: FeedBuilderContext): void => {
  c.item = [];
};

export const pushItem = (c: FeedBuilderContext): void => {
  if (c.item) c.items.push(c.item);
  c.item = null;
};

/** Adds the field to the item's flat list and to its parent field's children. */
export const openField = (c: FeedBuilderContext): void => {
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

export const closeField = (c: FeedBuilderContext): void => {
  c.stack.pop();
};

export const appendFieldText = (c: FeedBuilderContext): void => {
  const current = c.stack.at(-1);
  if (current) current.text += textValue(c);
};
