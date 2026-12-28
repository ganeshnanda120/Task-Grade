import { useState } from 'react';
import { createPortal } from 'react-dom';

/**
 * Displays single-line ellipsis-truncated text that adapts to any screen size.
 * Clicking opens a clean modal with the full text when truncated (or when alwaysClickable is true).
 */
export default function ClickableTruncatedText({
  text,
  label = 'Details',
  as: Component = 'span',
  className = '',
  prefix = null,
  alwaysClickable = false,
  style = undefined
}) {
  const [showFullModal, setShowFullModal] = useState(false);

  if (!text && text !== 0) return null;
  const fullText = String(text);

  const handleClick = (e) => {
    const el = e.currentTarget;
    const isOverflowing = el.scrollWidth > el.clientWidth + 1;
    if (alwaysClickable || isOverflowing) {
      e.stopPropagation();
      setShowFullModal(true);
    }
  };

  return (
    <>
      <Component
        className={`truncated-clickable-text ${className}`.trim()}
        style={style}
        title={fullText}
        onClick={handleClick}
      >
        {prefix}
        {fullText}
      </Component>

      {showFullModal && typeof document !== 'undefined' && createPortal(
        <div
          className="modal-backdrop"
          onClick={(e) => {
            e.stopPropagation();
            setShowFullModal(false);
          }}
        >
          <div
            className="modal-card full-text-preview-modal"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header-bar flex-between align-center">
              <h3 className="modal-title-text m-0">{label}</h3>
              <button
                type="button"
                className="modal-close-btn"
                onClick={() => setShowFullModal(false)}
                aria-label="Close"
              >
                &times;
              </button>
            </div>
            <div className="modal-body-scroll full-text-preview-body">
              <p className="full-text-preview-content">{fullText}</p>
            </div>
            <div className="modal-footer-bar flex-end">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setShowFullModal(false)}
              >
                Close
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}
    </>
  );
}
