// Converts the content of a page to an archive tree. This is where the rules for each kind of element are applied.
import { createElement, isBlank, type ArchiveElement, type ArchiveNode, type Attributes } from './archiveTree.ts';
import {
	childrenOf,
	findByTag,
	findElement,
	getAttribute,
	hasAttribute,
	isElement,
	isText,
	textContentOf,
	type DomElement,
	type DomNode,
} from './dom.ts';
import { keepElement, unwrapBlock, unwrapElement, unwrapInline, wrapInlineInParagraphs } from './elements.ts';
import { createHeadingLevelTracker } from './headingLevels.ts';
import {
	DECORATOR_IDS,
	DROPPED_TAGS,
	headingLevelOf,
	IGNORED_TAGS,
	KEPT_ATTRIBUTES_BY_TAG,
	KEPT_GLOBAL_ATTRIBUTES,
	KEPT_TAGS,
	LANDMARK_TAGS,
	MEDIA_KIND_BY_TAG,
} from './rules.ts';
import { normalizeText, toLineOfText } from './text.ts';
import {
	attachmentIdOf,
	decodeFragment,
	fileNameOf,
	firstSrcsetUrl,
	isEditorialImage,
	isFileUrl,
	isPlaceOnPage,
	linkKindOf,
	originalImageUrl,
	resolveUrl,
} from './urls.ts';

/** A link in the content of a page. */
export type Link = {
	/** The full URL the link points to. For a link to a place on the same page, only the fragment, such as `#hvem`. */
	href: string;
	/** The link text */
	text: string;
	/**
	 * - `page`: a page on the same site
	 * - `anchor`: a place on the same page
	 * - `file`: a document or a data file
	 * - `external`: a page on another site
	 * - `contact`: an e-mail address or a phone number
	 */
	kind: 'page' | 'anchor' | 'file' | 'external' | 'contact';
};

/** A document or a data file that a page links to, such as a PDF or a spreadsheet. */
export type DataFile = {
	/** The URL of the file */
	url: string;
	/** The file name, such as `tall.xlsx` */
	name: string;
	/**
	 * The id of the file in Enonic XP, as `<content id>:<fingerprint>`. A file has the same id on every page that links
	 * to it, and gets a new id when it is replaced. Missing for a file that isn't an attachment in XP.
	 */
	id?: string;
	/** The text of the first link to the file */
	text: string;
};

/**
 * An image, a video, a sound clip or an embed that was on the page. The archive doesn't store it. A placeholder marks
 * where it was.
 */
export type Media = {
	kind: 'image' | 'video' | 'audio' | 'embed';
	/** The alt text of an image, or the title of a video or an embed. Empty if the page gives none. */
	label: string;
	/**
	 * The URL of the media. Missing when the page gives none: for an inline `<svg>`, a Qbrick video, a `<canvas>`, or
	 * a `<video>` without a `src`.
	 */
	src?: string;
};

/**
 * What was removed from a page because it is not content: controls (forms, toggle buttons, copy-link links), icons
 * and decorative images. Elements in `IGNORED_TAGS`, such as scripts, are not counted.
 */
export type Dropped = {
	/**
	 * How many characters of text were removed. If this rises suddenly on pages that nobody edited, a frontend release
	 * has made
	 * a rule match more than it should.
	 */
	textLength: number;
	/** How many elements were removed, per tag: `{ form: 1, button: 2 }` */
	elements: Record<string, number>;
};

/** What `readContent()` returns. */
export type Content = {
	/** The content as an archive tree */
	nodes: ArchiveNode[];
	links: Link[];
	files: DataFile[];
	media: Media[];
	/** The names of the frontend components on the page, taken from the class names of their CSS modules */
	components: string[];
	/** The class prefix of the design system the page uses: `aksel` from Aksel 8, `navds` before that */
	classPrefix?: 'aksel' | 'navds';
	dropped: Dropped;
};

// What the converter needs to know about the elements around the node it is converting
type Context = {
	/**
	 * An image here is decoration and not content. The node is inside an illustration (an element that is hidden from
	 * screen readers and has no text), or inside a `<button>`, where an image is an icon.
	 */
	decorative: boolean;
	/** Inside a `<pre>`, where whitespace is kept as it is written */
	inPre: boolean;
	/** Inside a heading */
	inHeading: boolean;
	/**
	 * Inside the `<button aria-expanded>` of an accordion title. A heading in there is the title itself. It is not
	 * recorded as a heading that the content after it comes under.
	 */
	inAccordionTitle: boolean;
	/** The ids of the elements around the node */
	ancestorIds: string[];
};

// The context at the content root: not inside an illustration, a button, a <pre> or a heading, and no ancestor ids
const ROOT_CONTEXT: Context = {
	decorative: false,
	inPre: false,
	inHeading: false,
	inAccordionTitle: false,
	ancestorIds: [],
};

// The whitespace characters that HTML collapses. Not `\s`, which also matches the no-break space: that is content.
const COLLAPSIBLE_WHITESPACE = /[\t\n\f\r ]+/g;

// Next.js names the classes of a CSS module `<Component>_<class>__<hash>`, such as `Accordion_header__x7Yz2`. The
// component name goes in the diagnostics. No rule uses it.
const CSS_MODULE_CLASS = /^([A-Za-z][A-Za-z0-9]*)_[A-Za-z0-9-]+__[A-Za-z0-9_-]{5}$/;

// The protocols a link can have and stay a link. A link with any other protocol, such as `javascript:` or `sms:`, is
// unwrapped: its content is kept, without the link.
//
// `@itsy/html`, which writes the HTML, writes an `href` with one of these protocols as it is, and replaces any other
// with `about:blank#blocked`. A protocol that is added here has to be one that the library writes.
const LINK_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'tel:']);

/**
 * Finds the ids that the links on a page point to within the page itself.
 *
 * These are the only ids the archive keeps. Every other id is there for a script or a stylesheet, and React generates
 * many of them anew for each render.
 *
 * @example
 * On the page `https://www.nav.no/aap`:
 *
 * `<a href="#hvem">…</a> <a href="https://www.nav.no/aap#hvor-mye">…</a> <a href="/dagpenger#hvem-kan">…</a>`
 * → `Set { 'hvem', 'hvor-mye' }`
 */
const findLinkedIds = (root: DomNode, pageUrl: URL): Set<string> => {
	const linkedIds = new Set<string>();

	const visit = (node: DomNode): void => {
		if (isElement(node) && node.tagName === 'a') {
			const target = URL.parse(getAttribute(node, 'href') ?? '', pageUrl);
			if (target && isPlaceOnPage(target, pageUrl)) linkedIds.add(decodeFragment(target.hash.slice(1)));
		}
		childrenOf(node).forEach(visit);
	};
	visit(root);

	return linkedIds;
};

// The `id` attribute for an element that a link on the page points to. No attribute for any other element.
//
// `idAttribute('hvem')` → `{ id: 'hvem' }`
// `idAttribute(undefined)` → `{}`
const idAttribute = (linkedId: string | undefined): Attributes => (linkedId === undefined ? {} : { id: linkedId });

// The attributes that an archive element gets from the element of the page: the ones `KEPT_ATTRIBUTES_BY_TAG` lists
// for its tag, `lang` and `dir`, and the `aria-label` of a landmark. A <details> also gets `open`, whether it was
// open on the page or not.
//
// `<td class="tall" colspan="2" style="width: 50%">` → `{ colspan: '2' }`
const keptAttributesOf = (element: DomElement): Attributes => {
	const tag = element.tagName;
	const attrs: Attributes = {};

	for (const name of [...(KEPT_ATTRIBUTES_BY_TAG.get(tag) ?? []), ...KEPT_GLOBAL_ATTRIBUTES]) {
		const value = getAttribute(element, name);
		if (value !== undefined) attrs[name] = value;
	}
	if (LANDMARK_TAGS.has(tag)) {
		const label = normalizeText(getAttribute(element, 'aria-label') ?? '');
		if (label) attrs['aria-label'] = label;
	}
	// A <details> is archived open, so that what is inside it is shown, printed and found by a search in the page
	// without a click on its <summary>
	if (tag === 'details') attrs.open = '';

	return attrs;
};

// The level of the first heading inside an element, or undefined if there is none.
//
// `<button><h3>Tittel</h3></button>` → 3
// `<button><span>Tittel</span></button>` → undefined
const headingLevelInside = (element: DomElement): number | undefined => {
	const heading = findElement(
		element,
		(candidate) => candidate !== element && headingLevelOf(candidate.tagName) !== undefined
	);
	return heading && headingLevelOf(heading.tagName);
};

// Whether an element is a link, or is not kept as an element of its own: a wrapper such as <span>, but also an image
// or a button. The frontend's stylesheet puts space between two of these that are side by side.
const isLinkOrNotKept = (node: DomNode) => isElement(node) && (node.tagName === 'a' || !KEPT_TAGS.has(node.tagName));

/**
 * Converts the content of a page to an archive tree, and lists the links, files and media in it.
 *
 * - An element in `KEPT_TAGS` is kept, with the attributes that `KEPT_ATTRIBUTES_BY_TAG` lists for its tag.
 * - A wrapper such as `<div>` or `<span>` is replaced by its children.
 * - A script, a form or a toggle button is removed.
 * - An image, a video or an embed is replaced by a placeholder.
 * - An accordion item becomes a `<details>`, with its title as a heading in the `<summary>`.
 *
 * @example
 * On the page `https://www.nav.no/aap`:
 *
 * ```html
 * <div class="Card_card__x1y2z">
 *   <h2 class="aksel-heading">Hvem kan få?</h2>
 *   <div><span>Du må være</span> <a href="/medlem">medlem</a>.</div>
 *   <img src="https://www.nav.no/_/image/596b70e3-…:f0b68a67/width-768/figur.png" alt="Figur">
 *   <button aria-pressed="false">Vis alle</button>
 * </div>
 * ```
 *
 * gives these `nodes`, written as HTML:
 *
 * ```html
 * <h2>Hvem kan få?</h2>
 * <p>Du må være <a href="https://www.nav.no/medlem">medlem</a>.</p>
 * <span data-media="image" data-src="https://www.nav.no/_/image/596b70e3-…:f0b68a67/width-768/figur.png">Figur</span>
 * ```
 *
 * and
 *
 * ```ts
 * links: [{ href: 'https://www.nav.no/medlem', text: 'medlem', kind: 'page' }]
 * media: [{ kind: 'image', label: 'Figur', src: 'https://www.nav.no/_/image/596b70e3-…:f0b68a67/width-768/figur.png' }]
 * components: ['Card']
 * classPrefix: 'aksel'
 * dropped: { textLength: 8, elements: { button: 1 } }
 * ```
 *
 * @param root The element to read. Everything outside it is ignored.
 * @param pageUrl The public URL of the page. Relative links are resolved against it.
 */
export const readContent = (root: DomNode, pageUrl: URL): Content => {
	const links: Link[] = [];
	const filesByKey = new Map<string, DataFile>();
	const media: Media[] = [];
	const components = new Set<string>();
	const dropped: Dropped = { textLength: 0, elements: {} };
	let classPrefix: Content['classPrefix'];

	const linkedIds = findLinkedIds(root, pageUrl);
	const headingLevels = createHeadingLevelTracker();
	// The <summary> elements that convertButton() made from accordion titles. convertChildren() uses the set to tell
	// such a <summary> from one that the page had.
	const accordionSummaries = new Set<ArchiveNode>();

	// The functions from here to the end of readContent() share the variables above. To follow the conversion, start
	// at convert(), the last of them. It takes one node of the page and decides what becomes of it:
	//
	//   text                                  → the text, with its whitespace collapsed
	//   a control                             → drop()
	//   <img>, <svg>, <video>, <iframe>, …    → convertImage(), convertSvg(), convertMediaElement()
	//   <button>, <a>                         → convertButton(), convertLink()
	//   any other element                     → convertChildren(), then keepElement() or unwrapElement()

	// Reads the class names of an element for the diagnostics: which frontend components the page is made of, and
	// which design system prefix it uses. If a page has both prefixes, `classPrefix` is `aksel`.
	const recordClassNames = (element: DomElement) => {
		for (const className of (getAttribute(element, 'class') ?? '').split(/\s+/)) {
			if (className.startsWith('aksel-')) classPrefix = 'aksel';
			else if (className.startsWith('navds-')) classPrefix ??= 'navds';

			const component = CSS_MODULE_CLASS.exec(className)?.[1];
			if (component) components.add(component);
		}
	};

	// Counts an element and its text in `dropped`, and returns no nodes, which leaves the element out of the archive.
	// For controls, icons and decorative images.
	const drop = (element: DomElement): ArchiveNode[] => {
		dropped.elements[element.tagName] = (dropped.elements[element.tagName] ?? 0) + 1;
		dropped.textLength += normalizeText(textContentOf(element)).length;
		return [];
	};

	// Lists an image, a video or an embed in `media`, and returns the placeholder that replaces it:
	// `<span data-media="image" data-src="https://www.nav.no/_/image/…/figur.png">Sykefravær etter kjønn</span>`
	const addMediaPlaceholder = (kind: Media['kind'], label: string, src?: string): ArchiveNode[] => {
		media.push({ kind, label, ...(src ? { src } : {}) });
		return [createElement('span', { 'data-media': kind, ...(src ? { 'data-src': src } : {}) }, label ? [label] : [])];
	};

	// Replaces an <img> that an editor added with a placeholder, and drops one that is decoration or part of the
	// frontend's design. On the page https://www.nav.no/aap:
	//
	// `<img src="/_next/image?url=https%3A%2F%2Fwww.nav.no%2F_%2Fimage%2F…%2Ffigur.png&w=1440&q=90" alt="Figur">`
	// → `<span data-media="image" data-src="https://www.nav.no/_/image/…/figur.png">Figur</span>`
	//
	// `<img src="/gfx/chat.svg" alt="">` → dropped
	const convertImage = (image: DomElement, decorative: boolean): ArchiveNode[] => {
		// An <img> without `src` has its URL in `srcset`. The first URL in it is used.
		const src = getAttribute(image, 'src') ?? firstSrcsetUrl(getAttribute(image, 'srcset') ?? '');
		const url = originalImageUrl(src, pageUrl);
		if (decorative || !url || !isEditorialImage(url, pageUrl)) return drop(image);
		return addMediaPlaceholder('image', normalizeText(getAttribute(image, 'alt') ?? ''), url.href);
	};

	// Nearly every <svg> is an icon, and is dropped. One that is marked as an image and has a label is content:
	// `<svg role="img" aria-label="Diagram over ledighet">` → `<span data-media="image">Diagram over ledighet</span>`
	const convertSvg = (svg: DomElement, decorative: boolean): ArchiveNode[] => {
		const title = findByTag(svg, 'title');
		const label = normalizeText(getAttribute(svg, 'aria-label') ?? (title ? textContentOf(title) : ''));
		const isImage = getAttribute(svg, 'role') === 'img' && label !== '' && !decorative;
		return isImage ? addMediaPlaceholder('image', label) : drop(svg);
	};

	// Replaces a <video>, an <audio>, an <iframe> or another embedding element with a placeholder:
	// `<iframe src="https://player.vimeo.com/video/1" title="Film om Nav">`
	// → `<span data-media="embed" data-src="https://player.vimeo.com/video/1">Film om Nav</span>`
	const convertMediaElement = (element: DomElement, kind: Media['kind']): ArchiveNode[] => {
		// An <object> has its URL in `data`. A <video> or an <audio> can have it in a <source> inside it.
		const source = findElement(element, (child) => child.tagName === 'source' && hasAttribute(child, 'src'));
		const src =
			getAttribute(element, 'src') ?? getAttribute(element, 'data') ?? (source && getAttribute(source, 'src'));
		const label = normalizeText(getAttribute(element, 'title') ?? getAttribute(element, 'aria-label') ?? '');
		// An element with no URL at all, such as a <canvas>, gets a placeholder without `data-src`
		return addMediaPlaceholder(kind, label, resolveUrl(src, pageUrl)?.href);
	};

	// Converts a <button>. What it becomes depends on what the button does:
	//
	// - No text, or a toggle (`aria-pressed`, `aria-checked`): a control, which is dropped.
	// - `aria-expanded`: the title of an accordion item or of a "read more". It becomes a heading in a <summary>, and
	//   convertChildren() puts the <summary> and what comes after the button in a <details>:
	//   `<h2>Søknad</h2><button aria-expanded="false">Hvem kan få?</button><div>Alle.</div>`
	//   → `<h2>Søknad</h2><details open=""><summary><h3>Hvem kan få?</h3></summary><p>Alle.</p></details>`
	//   The heading has the title as plain text on one line. Links and emphasis in the title are not kept.
	//   The content that the button expands is in the HTML whether it is expanded or not.
	// - Anything else: the text is kept, because losing content is worse than keeping the label of a control.
	//
	// `childContext` is the context that the children of the button are converted in.
	const convertButton = (button: DomElement, childContext: Context, linkedId: string | undefined): ArchiveNode[] => {
		const isEmpty = normalizeText(textContentOf(button)) === '';
		const isToggle = hasAttribute(button, 'aria-pressed') || hasAttribute(button, 'aria-checked');
		if (isEmpty || isToggle) return drop(button);

		const isExpander = hasAttribute(button, 'aria-expanded');
		// An expander inside a heading, `<h3><button aria-expanded>`, is not an accordion title of its own: that heading
		// is the title, and stays a heading.
		const isAccordionTitle = isExpander && !childContext.inHeading;

		const children = convertChildren(button, {
			...childContext,
			decorative: true,
			inAccordionTitle: isAccordionTitle,
		});
		if (!isExpander) return unwrapBlock(linkedId, children);
		if (!isAccordionTitle) return unwrapInline(linkedId, children);

		const title = toLineOfText(children);
		// The button had text, but all of it was dropped: it was in a field label, for example. If a link on the page
		// points to the button, an empty <div> with its id is left for the link to point to.
		if (title === '') return linkedId === undefined ? [] : [createElement('div', { id: linkedId })];

		// A heading inside the button is the title itself, so the title gets the level of that heading
		const level = headingLevels.startTitle(button, headingLevelInside(button));
		const summary = createElement('summary', {}, [createElement(`h${level}`, idAttribute(linkedId), [title])]);
		accordionSummaries.add(summary);
		return [summary];
	};

	// Lists a file that the page links to. A file with several links to it is listed once, with the text of the first.
	const addFile = (target: URL, linkText: string) => {
		// Without the fragment: `tall.pdf#side=2` is the same file as `tall.pdf`
		const url = target.origin + target.pathname + target.search;
		const id = attachmentIdOf(target);
		const key = id ?? url;
		if (filesByKey.has(key)) return;
		filesByKey.set(key, { url, name: fileNameOf(target), ...(id ? { id } : {}), text: linkText });
	};

	// Converts an <a>: lists it in `links`, and keeps it with its `href` made absolute.
	// `<a href="/dagpenger" class="aksel-link">Dagpenger</a>` → `<a href="https://www.nav.no/dagpenger">Dagpenger</a>`
	//
	// `childContext` is the context that the children of the link are converted in. Its `ancestorIds` include the id of
	// the link itself.
	const convertLink = (link: DomElement, childContext: Context, linkedId: string | undefined): ArchiveNode[] => {
		const href = getAttribute(link, 'href')?.trim() ?? '';

		// Whether the link points to an element it is inside, or to itself: `<section id="del">…<a href="#del">`.
		// - Outside a heading, such a link is a "copy link" control that every section has. It is dropped.
		// - Inside a heading, it is a permalink around the text of the heading. The link is unwrapped below, and the
		//   text stays.
		const pointsToOwnSection = href.startsWith('#') && childContext.ancestorIds.includes(decodeFragment(href.slice(1)));
		if (pointsToOwnSection && !childContext.inHeading) return drop(link);

		let children = convertChildren(link, childContext);
		const target = href && !pointsToOwnSection ? URL.parse(href, pageUrl) : null;
		// Not a link the archive can keep: no `href`, a `javascript:` URL, or the permalink above. The text stays.
		if (!target || !LINK_PROTOCOLS.has(target.protocol)) return unwrapInline(linkedId, children);

		// A link with only an icon in it has its text in `aria-label`
		if (children.every(isBlank)) {
			const label = normalizeText(getAttribute(link, 'aria-label') ?? '');
			if (label) children = [label];
		}

		const kind = linkKindOf(target, pageUrl);
		// A link to a place on the same page keeps only its fragment, so that it points into the archived page
		const archivedHref = kind === 'anchor' ? target.hash : target.href;
		const text = toLineOfText(children);

		links.push({ href: archivedHref, text, kind });
		if (isFileUrl(target)) addFile(target, text);

		return keepElement('a', { href: archivedHref, ...idAttribute(linkedId) }, children);
	};

	// Converts the children of `parent` in order, and returns the results as one list.
	//
	// An accordion title and what comes after it in the same parent become one <details>. The item ends where the
	// parent ends, or where the next title starts:
	// `<button aria-expanded="false">A</button><div>a</div><button aria-expanded="false">B</button><div>b</div>`
	// → `<details open=""><summary><h2>A</h2></summary><p>a</p></details><details open=""><summary><h2>B</h2></summary><p>b</p></details>`
	const convertChildren = (parent: DomNode, context: Context): ArchiveNode[] => {
		const beforeFirstTitle: ArchiveNode[] = [];
		const accordionItems: { summary: ArchiveElement; panel: ArchiveNode[] }[] = [];
		// The last child that was converted to at least one node. A child that gave no nodes (a script, a comment, a
		// dropped control) is skipped: `<span>A</span><svg>…</svg><span>B</span>` still gets a space.
		let previous: DomNode | undefined;

		for (const child of childrenOf(parent)) {
			const converted = convert(child, context);
			if (converted.length === 0) continue;

			const [first] = converted;
			if (typeof first !== 'string' && accordionSummaries.has(first)) {
				accordionItems.push({ summary: first, panel: [] });
			} else {
				// What comes after an accordion title is the panel of that title
				const nodes = accordionItems.at(-1)?.panel ?? beforeFirstTitle;
				// The frontend's stylesheet puts space between two links or wrappers that are side by side, and the
				// archive doesn't have that stylesheet. Without a space here, `<span>Tittel</span><span>Beskrivelse</span>`
				// would read "TittelBeskrivelse".
				if (previous && isLinkOrNotKept(previous) && isLinkOrNotKept(child)) nodes.push(' ');
				nodes.push(...converted);
			}
			previous = child;
		}

		// Every child is converted. If one of them was an accordion title, the title stops applying here, and the
		// heading level goes back to what it was before that title. See headingLevels.ts.
		headingLevels.endTitleIn(parent);

		// A <details> is stored open, so that the stored HTML shows everything wherever it is opened. renderDocument()
		// closes them in the document it makes, unless it is given `details: 'open'`.
		const details = accordionItems.map(({ summary, panel }) =>
			createElement('details', { open: '' }, [summary, ...wrapInlineInParagraphs(panel)])
		);
		return [...beforeFirstTitle, ...details];
	};

	// Converts one node of the page to zero or more nodes of the archive tree
	const convert = (node: DomNode, context: Context): ArchiveNode[] => {
		// Outside <pre>, whitespace is collapsed to single spaces here. normalizeWhitespace() relies on that.
		if (isText(node)) return [context.inPre ? node.value : node.value.replace(COLLAPSIBLE_WHITESPACE, ' ')];
		if (!isElement(node)) return [];

		const tag = node.tagName;
		const id = getAttribute(node, 'id');
		if (IGNORED_TAGS.has(tag)) return [];
		// The decorator's header and footer. They are outside the content root, so they are only read when no content
		// root was found and the whole <body> is read.
		if (DECORATOR_IDS.has(id ?? '') || tag.startsWith('decorator-')) return [];

		recordClassNames(node);

		// A <label> that belongs to a form field is dropped along with the field
		const isFieldLabel =
			tag === 'label' &&
			(hasAttribute(node, 'for') || findElement(node, (element) => DROPPED_TAGS.has(element.tagName)) !== undefined);
		if (DROPPED_TAGS.has(tag) || isFieldLabel) return drop(node);

		// `aria-hidden` on an element without text marks an illustration. A closed accordion panel is `aria-hidden` too,
		// but it has text, and an image in it is content just like the text.
		const isIllustration = getAttribute(node, 'aria-hidden') === 'true' && normalizeText(textContentOf(node)) === '';
		const decorative = context.decorative || isIllustration;

		if (tag === 'svg') return convertSvg(node, decorative);
		if (tag === 'img') {
			const role = getAttribute(node, 'role');
			return convertImage(node, decorative || role === 'presentation' || role === 'none');
		}
		if (tag === 'picture') {
			// A <picture> is read as its <img>. Its <source> elements are other sizes and formats of the same image.
			const image = findByTag(node, 'img');
			return image ? convert(image, { ...context, decorative }) : [];
		}

		const mediaKind = MEDIA_KIND_BY_TAG.get(tag);
		if (mediaKind) return convertMediaElement(node, mediaKind);
		// The element that Qbrick's script puts its video player in. The frontend never renders a <video> on the server:
		// the script creates one when a visitor presses play. The attribute is for that script, so it will be there for
		// as long as Qbrick is the player.
		if (hasAttribute(node, 'data-qplayer-analytics')) {
			return addMediaPlaceholder('video', normalizeText(getAttribute(node, 'title') ?? ''));
		}

		const headingLevel = headingLevelOf(tag);
		const childContext: Context = {
			decorative,
			inPre: context.inPre || tag === 'pre',
			inHeading: context.inHeading || headingLevel !== undefined,
			inAccordionTitle: context.inAccordionTitle,
			ancestorIds: id === undefined ? context.ancestorIds : [...context.ancestorIds, id],
		};

		// The id of the element, if a link on the page points to it. An old-style `<a name="…">` is pointed to by its name.
		const name = tag === 'a' ? getAttribute(node, 'name') : undefined;
		const linkedId = [id, name].find((candidate) => candidate !== undefined && linkedIds.has(candidate));

		if (tag === 'button') return convertButton(node, childContext, linkedId);
		if (tag === 'a') return convertLink(node, childContext, linkedId);
		if (headingLevel !== undefined && !context.inAccordionTitle) headingLevels.recordHeading(headingLevel);

		const children = convertChildren(node, childContext);
		if (!KEPT_TAGS.has(tag)) return unwrapElement(tag, linkedId, children);

		const kept = keepElement(tag, { ...keptAttributesOf(node), ...idAttribute(linkedId) }, children);
		// A kept element that ends up empty is removed. If a link on the page points to it, an empty <div> with its id
		// is left for the link to point to. The replacement is always a <div>, never a <span>: keepElement() only removes
		// blocks, and returns an inline element also when it is empty.
		return kept.length === 0 && linkedId !== undefined ? [createElement('div', { id: linkedId })] : kept;
	};

	const nodes = wrapInlineInParagraphs(convertChildren(root, ROOT_CONTEXT));

	return {
		nodes,
		links,
		files: [...filesByKey.values()],
		media,
		components: [...components].toSorted(),
		...(classPrefix ? { classPrefix } : {}),
		dropped,
	};
};
