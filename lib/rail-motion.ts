// The tree is portalled to the body. Its reserved space, the native title
// controls and the rail must move in the same frame, including without a theme.
export const RAIL_MOTION = `
@media (min-width: 768px) {
  body:has(> aside[data-bb-right-rail][aria-label="File tree"]) {
    --file-tree-panel-time: 220ms;
    --file-tree-panel-ease: cubic-bezier(.32, .72, 0, 1);
    @media (prefers-reduced-motion: reduce) { --file-tree-panel-time: 0s; }
  }
  /* File Tree writes its exact reserved width to the body. Move the header
     controls, content edge and opaque rail together, including frame gutters.
     The resize handle must follow the pointer without interpolation. */
  body:has(> aside[data-bb-right-rail][aria-label="File tree"]) {
    transition: padding-right var(--file-tree-panel-time) var(--file-tree-panel-ease);
    &:has(> aside[data-bb-right-rail] > [role="separator"]:active) {
      transition: none;
    }
  }
  /* File Tree reserves an extra toggle slot when closed. Change that
     margin along with the body inset so BB's controls never step backwards. */
  body:has(> [data-file-tree-title-bar]) [data-framed] {
    [class*="-mr-"][class*="--bb-title-bar-trailing-edge-gap"] {
      transition: margin-right var(--file-tree-panel-time) var(--file-tree-panel-ease);
    }
    [class*="right-"][class*="--bb-title-bar-trailing-edge-gap"] {
      transition: right var(--file-tree-panel-time) var(--file-tree-panel-ease);
    }
  }
  /* The fixed tree toggle stays put. Its siblings mount at their final
     positions, while the native title bar is still crossing that space. */
  @media (prefers-reduced-motion: no-preference) {
    [data-file-tree-title-bar] > :not(:last-child) {
      animation: file-tree-tools-in 100ms ease-out 130ms backwards;
    }
  }
  aside[data-bb-right-rail][aria-label="File tree"] {
    transition: translate var(--file-tree-panel-time) var(--file-tree-panel-ease),
                display var(--file-tree-panel-time) allow-discrete;
    &[style*="display: none"] {
      translate: 100% 0;
      pointer-events: none;
    }
    @starting-style { translate: 100% 0; }
  }
}

@keyframes file-tree-tools-in {
  from { opacity: 0; visibility: hidden; }
  to { opacity: 1; visibility: visible; }
}
`;
