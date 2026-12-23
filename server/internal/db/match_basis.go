package db

import (
	"context"
	"database/sql"
	"errors"
)

// MatchBasis is the match a title had when a provider was asked about it. A provider takes
// seconds to answer and a library's lookup runs for hours, so a person may choose another match
// in between: every write of a provider's answer checks, in its own transaction, that the title
// still has the match the question was about, and writes nothing otherwise (ErrMatchChanged).
type MatchBasis struct {
	ItemID int64
	Match  MatchState
	// Provider is the one asked, and ProviderID the title's id there, "" for none yet. With no
	// Provider only Match is compared.
	Provider, ProviderID string
	// Numbering is the episode order and offset a show's episodes were asked for with; nil when
	// the answer does not depend on it.
	Numbering *EpisodeNumbering
	// Any accepts whatever match the title has: a person's own choice replaces it.
	Any bool
}

// ErrMatchChanged says a provider's answer was not stored because the title has another match
// by now, or is gone.
var ErrMatchChanged = errors.New("the title's match changed while the provider was asked")

// holds checks that the title still has the match the provider was asked about. A nil basis
// asks for no check.
func (m *MatchBasis) holds(b *batchTx) error {
	if m == nil || m.Any {
		return nil
	}
	now, err := m.read(b)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrMatchChanged
	}
	if err != nil {
		return err
	}
	if now.Match != m.Match || now.ProviderID != m.ProviderID || m.Numbering != nil && *now.Numbering != *m.Numbering {
		return ErrMatchChanged
	}
	return nil
}

func (m *MatchBasis) read(b *batchTx) (MatchBasis, error) {
	now := MatchBasis{ItemID: m.ItemID, Provider: m.Provider, Numbering: &EpisodeNumbering{}}
	err := b.queryRow(`SELECT match_state, ifnull((SELECT external_id FROM item_external_ids WHERE item_id = items.id AND provider = ?), ''),
		ifnull(extra ->> '$.episodeOrder', ''), ifnull(extra ->> '$.episodeOffset', 0) FROM items WHERE id = ?`, m.Provider, m.ItemID).
		Scan(&now.Match, &now.ProviderID, &now.Numbering.Order, &now.Numbering.Offset)
	return now, err
}

// moved is the match the title has after this transaction's own write: what the rest of the
// same answer, its pictures and its children, is stored against.
func (m *MatchBasis) moved(b *batchTx) (MatchBasis, error) {
	now, err := m.read(b)
	now.Numbering = m.Numbering
	return now, err
}

// DetailsComplete says that everything a provider's answer brought is stored, the title's
// pictures and children included, and sets when the title is next due. Until then a title
// whose details were stored Unfinished stays due at once, so an answer cut short is asked for
// again and not left without its episodes until the next refresh, weeks later.
func (d *DB) DetailsComplete(ctx context.Context, p Priority, basis MatchBasis, now int64) error {
	return d.write(ctx, p, func(tx *sql.Tx) error {
		b := newBatchTx(tx)
		defer b.close()
		if err := basis.holds(b); err != nil {
			return err
		}
		return b.scheduleRefresh(basis.ItemID, now)
	})
}

// dueAtOnce leaves a title due a refresh now. The failures counted against it stay, so a
// provider that keeps failing on its children is still asked less and less often.
func (b *batchTx) dueAtOnce(itemID, now int64) error {
	_, err := b.exec(`UPDATE items SET refresh_due = ? WHERE id = ? AND (parent_id IS NULL OR kind = 6)`, now, itemID)
	return err
}
