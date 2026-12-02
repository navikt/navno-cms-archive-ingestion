// Decides which heading level the title of an accordion gets.
import type { DomElement, DomNode } from './dom.ts';

// An accordion title that has been turned into a heading, and whose parent element is still being converted
type ActiveTitle = {
	/** The heading level the title was given */
	level: number;
	/** The current heading level just before the title */
	levelBefore: number;
	/** The smallest level among the real headings that came after the title: 2 if an `<h2>` did. `Infinity` if none did. */
	minLevelAfter: number;
	/**
	 * The element the title's button is a child of. The title applies until this element ends. It is only null in the
	 * type, because parse5 types `parentNode` as nullable.
	 */
	parent: DomNode | null;
};

/**
 * Makes a tracker that follows the heading levels while a page is converted, and decides which level each accordion
 * title gets.
 *
 * The frontend renders the title of an accordion item or a "read more" as a `<button aria-expanded>`, not as a
 * heading. The archive turns it into a heading inside a `<summary>`, one level below the heading it comes under.
 *
 * @example
 * ```html
 * <h2>Opptjening</h2>
 * <div>
 *   <button aria-expanded="false">Du har hatt inntekt</button>   <!-- becomes <h3> -->
 *   <div>
 *     <h4>Unntak</h4>
 *     <div><button aria-expanded="false">Les mer</button></div>  <!-- becomes <h5>, one below the <h4> -->
 *   </div>
 * </div>
 * <div>
 *   <button aria-expanded="false">Du har tjent nok</button>      <!-- becomes <h3>, like the first title -->
 * </div>
 * ```
 *
 * A title ends when its parent element ends, or when the next title with the same parent starts (the next item of
 * the same accordion). The level then goes back to what it was before the title. That is why the last title, "Du har
 * tjent nok", is an `<h3>` and not an `<h5>`.
 *
 * There is one exception. If a real heading at the level of the title or above it comes before the title ends (an
 * `<h2>` after a title that became an `<h2>` or an `<h3>`), that heading starts a new part of the page. The level is
 * then not set back when the title ends:
 *
 * ```html
 * <div>
 *   <button aria-expanded="false">A</button>   <!-- becomes <h2> -->
 *   <h2>Ny del</h2>
 * </div>
 * <button aria-expanded="false">B</button>     <!-- becomes <h3>, since it comes under "Ny del". Without the exception: <h2> -->
 * ```
 */
export const createHeadingLevelTracker = () => {
	// The level of the heading that the content being converted comes under. 1 before the first heading.
	let currentLevel = 1;

	// The innermost title is last. There is at most one active title per parent element.
	const activeTitles: ActiveTitle[] = [];

	/**
	 * Ends the title whose button is a child of `parent`, if there is one. Call it when every child of `parent` has
	 * been converted.
	 */
	const endTitleIn = (parent: DomNode | null): void => {
		const title = activeTitles.at(-1);
		if (title === undefined || title.parent !== parent) return;

		activeTitles.pop();
		const newPartBegan = title.minLevelAfter <= title.level;
		if (!newPartBegan) currentLevel = title.levelBefore;
	};

	return {
		/** Records a real heading, `<h1>` to `<h6>`. The content after it comes under that heading. */
		recordHeading: (level: number): void => {
			currentLevel = level;
			for (const title of activeTitles) title.minLevelAfter = Math.min(title.minLevelAfter, level);
		},

		/**
		 * Registers an accordion title, and returns the heading level it gets: one below the current level, and never
		 * below level 6. The title applies until `endTitleIn()` is called for the parent of its button, or until the next
		 * title with the same parent is registered.
		 *
		 * @param button The `<button aria-expanded>` that has the title in it
		 * @param ownLevel The level of the heading inside the button, if it has one. The title then gets that level:
		 *   `<button aria-expanded="false"><h3>Tittel</h3></button>` is an `<h3>`, whatever heading it comes under.
		 */
		startTitle: (button: DomElement, ownLevel?: number): number => {
			// The previous item of the same accordion may be a sibling of this button. Its title ends here.
			endTitleIn(button.parentNode);

			const level = ownLevel ?? Math.min(currentLevel + 1, 6);
			activeTitles.push({ level, levelBefore: currentLevel, minLevelAfter: Infinity, parent: button.parentNode });
			currentLevel = level;
			return level;
		},

		endTitleIn,
	};
};
