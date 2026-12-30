# Reciter-5 product roadmap

Existing functionality: Authentication, selected-document synchronization with automatic opt-in, categories, and AI category suggestions. The above-article link interface is rejected and will be removed.

## Next
1. **UX and typography redesign.** Rethink the entire user experience, including desktop and mobile layouts, navigation, reading, listening and library organization. Design a wireframe accommodating future features before implementation.
2. **Consolidate tested features into main.**
3. **[Morning interview and ChatGPT publishing](morning-interview-and-publishing.md).** Includes the daily playlist, scheduled reviews and secure publishing.
4. **Cross-device synchronization.** Extend to daily learning packages, listening progress and Trash.
5. **AI dialogue during narration.** Pause, ask about the current passage, receive an answer, and resume from the same position.
6. **Eyes-free iPhone playback.** Reliable headset and lock-screen controls; verify Gemini audio and voice switching on an actual iPhone.

## Later
7. **Bookmarks and highlights.**
8. **Summaries.** Different lengths and perspectives.
9. **Comprehension quizzes and quiz-based spaced repetition.**
10. **Automatic inline wiki links (postponed).** Articles have titles, permanent internal IDs and optional unique link identifiers. For example, every occurrence of “Kortrijk” in an article links to the Kortrijk article. A title like “What I learned today” may be about “Robotic arms”, but we detect 4 words so exclude linking. Only 1-2-word-titles get link identifiers. Detect matching words and word-pairs when displaying an article so links can appear as such.
11. **Backlinks.** Show which articles refer to the current article once inline links are available.
12. **Technical cleanup.** Revisit the stable-ID and navigation logic created for the rejected above-article link system. Remove unused code.
