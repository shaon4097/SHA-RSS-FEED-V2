// BUILDER TRANSITION TABLE: data only. Turns tokens into feed items.
// Event = token type (open / close / text / cdata), plus EOF after the last token.

import { never, type Transition } from "./fsm/src";
import type { FeedBuilderContext, FeedBuilderEvent, FeedBuilderState } from "./parser/types";
import {
  isFeedRoot, isItemTag, isTitleTag, isFirstTitle, inTitle, hasParentField,
  setFormat, titleOn, titleOff, appendTitle, startItem, pushItem, openField, closeField, appendFieldText,
} from "./parser/builderActions";

export const feedBuilderTransitionTable: Transition<FeedBuilderState, FeedBuilderEvent, FeedBuilderContext>[] = [
  // from         event      to          condition / guard                                      action
  { from: "ROOT",    event: "open",  to: "CHANNEL", guard: isFeedRoot, error: "UNSUPPORTED_FORMAT",   action: setFormat },
  { from: "ROOT",    event: "EOF",   to: "ROOT",    guard: never, error: "NOT_XML_FEED" },
  { from: "ROOT",    event: "*",     to: "ROOT" },                                                            // whitespace before the root

  { from: "CHANNEL", event: "open",  to: "ITEM",    condition: isItemTag,                              action: startItem },
  { from: "CHANNEL", event: "open",  to: "CHANNEL", condition: isFirstTitle,                           action: titleOn },
  { from: "CHANNEL", event: "close", to: "CHANNEL", condition: isTitleTag,                             action: titleOff },
  { from: "CHANNEL", event: "text",  to: "CHANNEL", condition: inTitle,                                action: appendTitle },
  { from: "CHANNEL", event: "cdata", to: "CHANNEL", condition: inTitle,                                action: appendTitle },
  { from: "CHANNEL", event: "EOF",   to: "DONE" },
  { from: "CHANNEL", event: "*",     to: "CHANNEL" },                                                         // other channel tags: ignored

  { from: "ITEM",    event: "open",  to: "FIELD",                                                      action: openField },
  { from: "ITEM",    event: "close", to: "CHANNEL",                                                    action: pushItem },
  { from: "ITEM",    event: "EOF",   to: "ITEM",    guard: never, error: "INCOMPLETE_ITEM" },
  { from: "ITEM",    event: "*",     to: "ITEM" },                                                            // whitespace between fields

  { from: "FIELD",   event: "open",  to: "FIELD",                                                      action: openField },
  { from: "FIELD",   event: "close", to: "FIELD",   condition: hasParentField,                         action: closeField },
  { from: "FIELD",   event: "close", to: "ITEM",                                                       action: closeField },
  { from: "FIELD",   event: "text",  to: "FIELD",                                                      action: appendFieldText },
  { from: "FIELD",   event: "cdata", to: "FIELD",                                                      action: appendFieldText },
  { from: "FIELD",   event: "EOF",   to: "FIELD",   guard: never, error: "INCOMPLETE_ITEM" },
];
