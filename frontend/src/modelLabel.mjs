/** A model slug is display text, not an identity: strip the local vendor prefix only. */
export const modelLabel=(name,fallback='Local model')=>String(name||fallback).replace(/^huihui_ai\//,'');
