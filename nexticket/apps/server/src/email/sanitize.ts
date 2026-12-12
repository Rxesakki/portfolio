import sanitizeHtml from 'sanitize-html';

/**
 * Server-side sanitising for "view original email" (Module 06/17). Email HTML is untrusted:
 * only formatting survives. Scripts, event handlers, forms, iframes, objects, CSS that can load
 * resources, and javascript:/data: links are removed. Remote images are blocked (they are
 * tracking pixels as often as not) and counted so the UI can say so. Inline images keep their
 * cid: reference; the client swaps it for the attachment it downloads with the user's token.
 * Clients should still render the result in a sandboxed frame with a restrictive CSP.
 */

const SAFE_DATA_IMAGE = /^data:image\/(png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]+$/i;
const COLOR = /^(#[0-9a-f]{3,8}|[a-z]{3,20}|rgba?\(\s*[\d.\s,%]+\))$/i;
const LENGTH = /^\d{1,4}(\.\d+)?(px|pt|em|rem|%)$/i;

export interface SanitizedEmail {
  html: string;
  blockedRemoteImages: number;
  inlineImageCids: string[];
}

export function sanitizeEmailHtml(html: string): SanitizedEmail {
  let blockedRemoteImages = 0;
  const cids = new Set<string>();
  const clean = sanitizeHtml(html.length > 2_000_000 ? html.slice(0, 2_000_000) : html, {
    allowedTags: [
      ...sanitizeHtml.defaults.allowedTags.filter((t) => t !== 'style'),
      'img', 'span', 'font', 'center', 'u', 's', 'sub', 'sup', 'small', 'big',
    ],
    disallowedTagsMode: 'discard',
    allowedAttributes: {
      a: ['href', 'title', 'target', 'rel'],
      img: ['src', 'alt', 'width', 'height', 'title'],
      td: ['colspan', 'rowspan', 'align', 'valign', 'width'],
      th: ['colspan', 'rowspan', 'align', 'valign', 'width'],
      table: ['width', 'border', 'cellpadding', 'cellspacing', 'align'],
      font: ['color', 'size'],
      '*': ['style', 'dir', 'lang'],
    },
    allowedStyles: {
      '*': {
        color: [COLOR],
        'background-color': [COLOR],
        'text-align': [/^(left|right|center|justify)$/i],
        'font-weight': [/^(normal|bold|bolder|lighter|[1-9]00)$/i],
        'font-style': [/^(normal|italic|oblique)$/i],
        'text-decoration': [/^(none|underline|line-through|overline)$/i],
        'font-size': [LENGTH, /^(x{0,2}-?small|medium|x{0,2}-?large|smaller|larger)$/i],
        'font-family': [/^[\w\s,'"-]{1,100}$/],
        padding: [LENGTH, /^(\d{1,4}(px|pt|em|%)?\s*){1,4}$/i],
        margin: [LENGTH, /^(\d{1,4}(px|pt|em|%)?\s*){1,4}$/i],
        width: [LENGTH],
        border: [/^\d{1,2}px\s+(solid|dashed|dotted)\s+(#[0-9a-f]{3,8}|[a-z]{3,20})$/i],
      },
    },
    allowedSchemes: ['http', 'https', 'mailto'],
    allowedSchemesByTag: { img: ['cid', 'data'] },
    allowProtocolRelative: false,
    transformTags: {
      a: (tagName, attribs) => ({
        tagName,
        attribs: { ...attribs, target: '_blank', rel: 'noopener noreferrer nofollow' },
      }),
      img: (tagName, attribs) => {
        const src = (attribs.src ?? '').trim();
        const out = { ...attribs };
        if (/^cid:/i.test(src)) {
          cids.add(src.slice(4).replace(/^<|>$/g, ''));
        } else if (!SAFE_DATA_IMAGE.test(src)) {
          if (src) blockedRemoteImages++;
          delete out.src;
          out.alt = out.alt || '[image blocked]';
        }
        return { tagName, attribs: out };
      },
    },
  });
  return { html: clean, blockedRemoteImages, inlineImageCids: [...cids] };
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/** Plain text typed in NexTicket as simple HTML (escaped; line breaks kept). */
export function textToHtml(text: string): string {
  return text
    .split(/\n{2,}/)
    .map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`)
    .join('\n');
}
