package live

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"

	"github.com/PorticoMediaServer/portico/server/internal/mediaexec"
	"github.com/PorticoMediaServer/portico/server/internal/mediatools"
)

// Most IPTV channels are HLS: a playlist naming short MPEG-TS or fMP4 pieces, renewed as
// the channel goes on, rather than one stream. The input follows the playlist and writes the
// pieces in order, as one stream, so everything after the connection (sharing, rewind,
// recording, the player) is the same as for a source that sends MPEG-TS.

const (
	hlsPlaylistLimit = 1 << 20
	hlsPieceLimit    = 64 << 20
	hlsFetchFor      = 30 * time.Second // the most one playlist or piece may take
	hlsStartBack     = 3                // a channel starts this many pieces behind the newest, as players do
)

type hlsPlaylist struct {
	variant      *url.URL // a master playlist's selected variant
	audioVariant *url.URL // optional separate audio rendition URI (#EXT-X-MEDIA:TYPE=AUDIO)
	pieces       []hlsPiece
	target       time.Duration
	ended        bool
	unreadable   string // why the pieces cannot be read
}

type hlsKey struct {
	method string
	uri    *url.URL
	iv     []byte // 16 bytes when explicit, nil to derive from media sequence
}

type hlsMap struct {
	uri       *url.URL
	byteRange string // HTTP Range value "start-end", or ""
	key       *hlsKey
}

type hlsPiece struct {
	sequence  int64
	address   *url.URL
	byteRange string // HTTP Range value "start-end", or ""
	key       *hlsKey
	initMap   *hlsMap
}

// followHLS follows a playlist the source answered with (its first answer is body, from
// address) until the channel ends, the playlist stops moving, or reading it fails.
func (in *Input) followHLS(ctx context.Context, address *url.URL, body io.Reader, w *segmentWriter) error {
	text, err := io.ReadAll(io.LimitReader(body, hlsPlaylistLimit))
	if err != nil {
		return err
	}
	list := parseHLS(text, address)
	if list.variant != nil {
		audioURL := list.audioVariant
		if audioURL != nil {
			// Enforce the public->private locality boundary on EXT-X-MEDIA audio URIs
			// before checking whether ffmpeg is installed to mux separate audio.
			if c := chainFromContext(ctx); c != nil && c.isPublic() {
				if err := checkHostPublic(ctx, audioURL.Hostname(), true); err != nil {
					return err
				}
			}
			if muxErr, ok := in.tryMuxSeparateAudio(ctx, list.variant, audioURL, w); ok {
				return muxErr
			}
		}
		if text, address, err = in.hlsPlaylist(ctx, list.variant); err != nil {
			return err
		}
		if list = parseHLS(text, address); list.variant != nil {
			return fmt.Errorf("%w: the source's playlist names only other playlists", errPermanent)
		}
	}
	return in.followMediaPlaylist(ctx, address, list, w, &in.hlsLast, &in.hlsStarted)
}

func (in *Input) followMediaPlaylist(ctx context.Context, address *url.URL, list hlsPlaylist, out io.Writer, lastSeq *int64, started *bool) error {
	sw, _ := out.(*segmentWriter)
	keyCache := map[string][]byte{}
	initCache := map[string][]byte{}
	var lastInitKey string
	var quiet time.Time // since when the playlist has brought nothing new
	for {
		if list.unreadable != "" {
			return fmt.Errorf("%w: the source sends %s, which this server cannot read", errPermanent, list.unreadable)
		}
		// The first time, and when the source has started its numbering again, begin a few
		// pieces behind the newest.
		if n := len(list.pieces); n > 0 && (!*started || list.pieces[n-1].sequence < *lastSeq) {
			*lastSeq, *started = list.pieces[max(n-hlsStartBack, 0)].sequence-1, true
		}
		moved := false
		for _, piece := range list.pieces {
			if piece.sequence <= *lastSeq {
				continue
			}
			if piece.initMap != nil {
				initData, err := in.hlsInitSegment(ctx, piece.initMap, keyCache, initCache)
				if err != nil {
					if endsChannel(err) || ctx.Err() != nil {
						return err
					}
					continue // asked for again with the next playlist
				}
				mapKey := piece.initMap.uri.String() + "|" + piece.initMap.byteRange
				if sw != nil {
					sw.setInit(initData)
				} else if mapKey != lastInitKey {
					if _, err := out.Write(initData); err != nil {
						return err
					}
				}
				lastInitKey = mapKey
			}
			// A piece that cannot be fetched is a moment lost, not the channel; but a playlist
			// whose pieces never come is a channel that stopped.
			ok, err := in.copyPiece(ctx, piece, keyCache, out, sw)
			if err != nil && endsChannel(err) {
				return err
			}
			if ok {
				moved = true
			}
			if ctx.Err() != nil {
				return ctx.Err()
			}
			*lastSeq = piece.sequence
		}
		if list.ended {
			return io.EOF
		}
		now := in.t.now()
		if moved || quiet.IsZero() {
			quiet = now
		} else if now.Sub(quiet) >= 3*list.target {
			return errors.New("the source's playlist stopped moving")
		}
		// As players do: wait a piece's length after a change, half of it when nothing changed.
		wait := list.target
		if !moved {
			wait /= 2
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(wait):
		}
		var text []byte
		var err error
		if text, address, err = in.hlsPlaylist(ctx, address); err != nil {
			return err
		}
		if list = parseHLS(text, address); list.variant != nil {
			return fmt.Errorf("%w: the source's playlist names only other playlists", errPermanent)
		}
	}
}

// endsChannel says whether a piece, init segment or key which could not be read ends the
// channel. A refusal of its address does not: a piece may have expired, or not be everywhere
// yet, and a signed address lasts only so long. The playlist's own address is what says that
// a channel is gone.
func endsChannel(err error) bool {
	var status *streamStatusError
	if errors.As(err, &status) {
		return false
	}
	return errors.Is(err, errPermanent) || errors.Is(err, ErrRedirectInward)
}

// tryMuxSeparateAudio muxes separate HLS video and audio media playlists locally via ffmpeg
// over OS pipes so all HTTP fetches still pass through our dialguard-protected client.
// Returns (err, true) if muxing was attempted, or (nil, false) to fall back to video-only.
func (in *Input) tryMuxSeparateAudio(ctx context.Context, videoURL, audioURL *url.URL, w *segmentWriter) (error, bool) {
	ffmpegPath, err := exec.LookPath(mediatools.Resolve("ffmpeg"))
	if err != nil {
		in.t.log.Warn("ffmpeg unavailable for separate HLS audio rendition; falling back to video only", "channel", in.ChannelID)
		return nil, false
	}
	vText, vAddr, err := in.hlsPlaylist(ctx, videoURL)
	if err != nil {
		return err, true
	}
	vList := parseHLS(vText, vAddr)
	if vList.variant != nil {
		return fmt.Errorf("%w: the source's playlist names only other playlists", errPermanent), true
	}
	if vList.unreadable != "" {
		return fmt.Errorf("%w: the source sends %s, which this server cannot read", errPermanent, vList.unreadable), true
	}
	aText, aAddr, err := in.hlsPlaylist(ctx, audioURL)
	if err != nil {
		if errors.Is(err, ErrRedirectInward) {
			return err, true
		}
		in.t.log.Warn("HLS separate audio rendition unavailable; falling back to video only", "channel", in.ChannelID, "error", err)
		return nil, false
	}
	aList := parseHLS(aText, aAddr)
	if aList.variant != nil || aList.unreadable != "" {
		return nil, false
	}

	vR, vW, err := os.Pipe()
	if err != nil {
		return nil, false
	}
	aR, aW, err := os.Pipe()
	if err != nil {
		vR.Close()
		vW.Close()
		return nil, false
	}

	muxCtx, muxCancel := context.WithCancel(ctx)
	defer muxCancel()

	cmd, err := mediaexec.CommandContext(muxCtx, mediaexec.Job{
		Executable: ffmpegPath,
		Args: []string{
			"-hide_banner", "-loglevel", "error",
			"-protocol_whitelist", "pipe",
			"-i", "pipe:3",
			"-i", "pipe:4",
			"-map", "0:v:0",
			"-map", "1:a:0",
			"-c", "copy",
			"-f", "mpegts",
			"pipe:1",
		},
		Files:        []*os.File{vR, aR},
		MaxFileBytes: mediaexec.NoOutputFiles,
	})
	if err != nil {
		vR.Close()
		vW.Close()
		aR.Close()
		aW.Close()
		in.t.log.Warn("ffmpeg unavailable through mediaexec for separate HLS audio; falling back to video only", "channel", in.ChannelID, "error", err)
		return nil, false
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		vR.Close()
		vW.Close()
		aR.Close()
		aW.Close()
		return nil, false
	}
	if err := cmd.Start(); err != nil {
		vR.Close()
		vW.Close()
		aR.Close()
		aW.Close()
		return nil, false
	}
	// Parent closes read ends after child inherits them.
	vR.Close()
	aR.Close()

	var vSeq, aSeq int64
	var vStarted, aStarted bool
	vErrCh := make(chan error, 1)
	aErrCh := make(chan error, 1)
	go func() {
		err := in.followMediaPlaylist(muxCtx, vAddr, vList, vW, &vSeq, &vStarted)
		vW.Close()
		if err != nil && !errors.Is(err, io.EOF) {
			muxCancel()
		}
		vErrCh <- err
	}()
	go func() {
		err := in.followMediaPlaylist(muxCtx, aAddr, aList, aW, &aSeq, &aStarted)
		aW.Close()
		if err != nil && !errors.Is(err, io.EOF) {
			muxCancel()
		}
		aErrCh <- err
	}()

	_, copyErr := io.Copy(w, stdout)
	muxCancel()
	waitErr := cmd.Wait()
	vErr := <-vErrCh
	aErr := <-aErrCh

	if w.delivered {
		if copyErr != nil {
			return copyErr, true
		}
		if vErr != nil {
			return vErr, true
		}
		if aErr != nil {
			return aErr, true
		}
		return waitErr, true
	}
	// Nothing was delivered (e.g., incompatible codecs); allow caller to fall back cleanly.
	if ctx.Err() != nil {
		return ctx.Err(), true
	}
	if errors.Is(vErr, errPermanent) || errors.Is(vErr, ErrRedirectInward) {
		return vErr, true
	}
	if errors.Is(aErr, ErrRedirectInward) {
		return aErr, true
	}
	return nil, false
}

// hlsPlaylist fetches a playlist and answers it with its address after any redirect.
func (in *Input) hlsPlaylist(ctx context.Context, address *url.URL) ([]byte, *url.URL, error) {
	ctx, cancel := context.WithTimeout(ctx, hlsFetchFor)
	defer cancel()
	resp, err := in.get(ctx, address.String())
	if err != nil {
		return nil, nil, err
	}
	defer resp.Body.Close()
	text, err := io.ReadAll(io.LimitReader(resp.Body, hlsPlaylistLimit))
	return text, resp.Request.URL, err
}

func (in *Input) hlsFetchKey(ctx context.Context, key *hlsKey, cache map[string][]byte) ([]byte, error) {
	if key == nil || key.uri == nil {
		return nil, errors.New("missing HLS key URI")
	}
	u := key.uri.String()
	if b, ok := cache[u]; ok {
		return b, nil
	}
	kCtx, cancel := context.WithTimeout(ctx, hlsFetchFor)
	defer cancel()
	resp, err := in.get(kCtx, u)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 64))
	if err != nil {
		return nil, err
	}
	if len(raw) != aes.BlockSize {
		return nil, fmt.Errorf("%w: invalid AES-128 key length %d", errPermanent, len(raw))
	}
	cache[u] = raw
	return raw, nil
}

func (in *Input) hlsInitSegment(ctx context.Context, m *hlsMap, keyCache, initCache map[string][]byte) ([]byte, error) {
	cacheKey := m.uri.String() + "|" + m.byteRange
	if b, ok := initCache[cacheKey]; ok {
		return b, nil
	}
	pCtx, cancel := context.WithTimeout(ctx, hlsFetchFor)
	defer cancel()
	resp, err := in.getRange(pCtx, m.uri.String(), m.byteRange)
	if err != nil {
		return nil, err
	}
	guarded := newIdleTimeoutReader(resp.Body, cancel, min(in.readTimeout(), hlsFetchFor))
	defer guarded.Close()
	data, err := io.ReadAll(io.LimitReader(guarded, hlsPieceLimit))
	if err != nil {
		return nil, err
	}
	if m.key != nil {
		keyBytes, err := in.hlsFetchKey(ctx, m.key, keyCache)
		if err != nil {
			return nil, err
		}
		if data, err = decryptAES128CBC(data, keyBytes, m.key.iv, 0); err != nil {
			return nil, err
		}
	}
	initCache[cacheKey] = data
	return data, nil
}

func decryptAES128CBC(data, key, explicitIV []byte, sequence int64) ([]byte, error) {
	if len(data) == 0 || len(data)%aes.BlockSize != 0 {
		return nil, errors.New("encrypted HLS piece is not a multiple of AES block size")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	var iv [aes.BlockSize]byte
	if len(explicitIV) == aes.BlockSize {
		copy(iv[:], explicitIV)
	} else {
		binary.BigEndian.PutUint64(iv[8:], uint64(sequence))
	}
	out := make([]byte, len(data))
	cipher.NewCBCDecrypter(block, iv[:]).CryptBlocks(out, data)
	// Strip PKCS#7 padding.
	pad := int(out[len(out)-1])
	if pad == 0 || pad > aes.BlockSize || pad > len(out) {
		return nil, errors.New("invalid PKCS#7 padding in encrypted HLS piece")
	}
	for i := len(out) - pad; i < len(out); i++ {
		if int(out[i]) != pad {
			return nil, errors.New("invalid PKCS#7 padding in encrypted HLS piece")
		}
	}
	return out[:len(out)-pad], nil
}

// copyPiece writes one piece into the input and says whether it brought anything. For
// MPEG-TS pieces, what is left of a broken packet is dropped so the next piece starts cleanly.
func (in *Input) copyPiece(ctx context.Context, piece hlsPiece, keyCache map[string][]byte, out io.Writer, sw *segmentWriter) (bool, error) {
	if sw != nil && !sw.raw {
		defer func() { sw.held = sw.held[:0] }()
	}
	pCtx, cancel := context.WithTimeout(ctx, hlsFetchFor)
	defer cancel()
	resp, err := in.getRange(pCtx, piece.address.String(), piece.byteRange)
	if err != nil {
		return false, err
	}
	guarded := newIdleTimeoutReader(resp.Body, cancel, min(in.readTimeout(), hlsFetchFor))
	defer guarded.Close()
	if piece.key != nil {
		keyBytes, err := in.hlsFetchKey(ctx, piece.key, keyCache)
		if err != nil {
			return false, err
		}
		enc, err := io.ReadAll(io.LimitReader(guarded, hlsPieceLimit))
		if err != nil || len(enc) == 0 {
			return false, err
		}
		plain, err := decryptAES128CBC(enc, keyBytes, piece.key.iv, piece.sequence)
		if err != nil {
			return false, err
		}
		n, err := out.Write(plain)
		return n > 0, err
	}
	n, err := io.Copy(out, guarded)
	return n > 0, err
}

// parseHLSAttrs parses an HLS attribute-list (KEY=VALUE pairs where VALUE may be quoted
// and contain commas).
func parseHLSAttrs(s string) map[string]string {
	out := map[string]string{}
	i := 0
	for i < len(s) {
		for i < len(s) && (s[i] == ' ' || s[i] == '\t' || s[i] == ',') {
			i++
		}
		eq := strings.IndexByte(s[i:], '=')
		if eq < 0 {
			break
		}
		key := strings.TrimSpace(s[i : i+eq])
		i += eq + 1
		if i >= len(s) {
			break
		}
		var val string
		if s[i] == '"' {
			i++
			start := i
			for i < len(s) && s[i] != '"' {
				i++
			}
			val = s[start:i]
			if i < len(s) && s[i] == '"' {
				i++
			}
		} else {
			start := i
			for i < len(s) && s[i] != ',' {
				i++
			}
			val = strings.TrimSpace(s[start:i])
		}
		if key != "" {
			out[key] = val
		}
	}
	return out
}

func parseHLSByteRange(val string, prevEnd int64) (rangeHeader string, nextOffset int64, ok bool) {
	lengthStr, offsetStr, hasAt := strings.Cut(strings.TrimSpace(val), "@")
	length, err := strconv.ParseInt(lengthStr, 10, 64)
	if err != nil || length <= 0 {
		return "", prevEnd, false
	}
	start := prevEnd
	if hasAt {
		if off, err := strconv.ParseInt(offsetStr, 10, 64); err == nil && off >= 0 {
			start = off
		} else {
			return "", prevEnd, false
		}
	}
	end := start + length - 1
	return fmt.Sprintf("%d-%d", start, end), end + 1, true
}

func parseHLSIV(raw string) ([]byte, error) {
	raw = strings.TrimSpace(raw)
	raw = strings.TrimPrefix(strings.TrimPrefix(raw, "0x"), "0X")
	if len(raw) > 32 {
		return nil, errors.New("IV too long")
	}
	if len(raw)%2 == 1 {
		raw = "0" + raw
	}
	b, err := hex.DecodeString(raw)
	if err != nil {
		return nil, err
	}
	iv := make([]byte, aes.BlockSize)
	copy(iv[aes.BlockSize-len(b):], b)
	return iv, nil
}

// parseHLS reads a master or media playlist; addresses in it are relative to base.
func parseHLS(text []byte, base *url.URL) hlsPlaylist {
	list := hlsPlaylist{target: 10 * time.Second}
	var sequence int64
	type streamVariant struct {
		url        *url.URL
		bandwidth  int64
		audioGroup string
	}
	type audioRendition struct {
		uri        *url.URL
		hasURI     bool
		isDefault  bool
		autoselect bool
	}
	var variants []streamVariant
	audioGroups := map[string][]audioRendition{}
	pendingVariant := false
	var curBandwidth int64
	var curAudioGroup string
	var curKey *hlsKey
	var curMap *hlsMap
	var curByteRange string
	var nextRangeOffset int64

	for _, line := range strings.Split(strings.TrimPrefix(string(text), "\uFEFF"), "\n") {
		line = strings.TrimSpace(line)
		tag, value, _ := strings.Cut(line, ":")
		switch {
		case line == "":
		case tag == "#EXT-X-MEDIA":
			attrs := parseHLSAttrs(value)
			if attrs["TYPE"] == "AUDIO" && attrs["GROUP-ID"] != "" {
				var r audioRendition
				r.isDefault = attrs["DEFAULT"] == "YES"
				r.autoselect = attrs["AUTOSELECT"] == "YES"
				if rawURI := attrs["URI"]; rawURI != "" {
					if u, err := base.Parse(rawURI); err == nil {
						r.uri, r.hasURI = u, true
					}
				}
				audioGroups[attrs["GROUP-ID"]] = append(audioGroups[attrs["GROUP-ID"]], r)
			}
		case tag == "#EXT-X-STREAM-INF":
			attrs := parseHLSAttrs(value)
			pendingVariant = true
			curBandwidth, _ = strconv.ParseInt(attrs["BANDWIDTH"], 10, 64)
			curAudioGroup = attrs["AUDIO"]
		case tag == "#EXT-X-MEDIA-SEQUENCE":
			sequence, _ = strconv.ParseInt(strings.TrimSpace(value), 10, 64)
		case tag == "#EXT-X-TARGETDURATION":
			if seconds, err := strconv.ParseFloat(strings.TrimSpace(value), 64); err == nil && seconds > 0 {
				list.target = time.Duration(seconds * float64(time.Second))
			}
		case tag == "#EXT-X-ENDLIST":
			list.ended = true
		case tag == "#EXT-X-KEY":
			attrs := parseHLSAttrs(value)
			method := strings.ToUpper(attrs["METHOD"])
			switch method {
			case "", "NONE":
				curKey = nil
			case "AES-128":
				u, err := base.Parse(attrs["URI"])
				if err != nil || attrs["URI"] == "" {
					list.unreadable = "encrypted HLS without a valid key address"
					continue
				}
				k := &hlsKey{method: method, uri: u}
				if rawIV := attrs["IV"]; rawIV != "" {
					iv, err := parseHLSIV(rawIV)
					if err != nil {
						list.unreadable = "encrypted HLS with an invalid IV"
						continue
					}
					k.iv = iv
				}
				curKey = k
			default:
				list.unreadable = "encrypted HLS (" + method + ")"
			}
		case tag == "#EXT-X-MAP":
			attrs := parseHLSAttrs(value)
			if rawURI := attrs["URI"]; rawURI != "" {
				if u, err := base.Parse(rawURI); err == nil {
					m := &hlsMap{uri: u, key: curKey}
					if br := attrs["BYTERANGE"]; br != "" {
						if hdr, _, ok := parseHLSByteRange(br, 0); ok {
							m.byteRange = hdr
						}
					}
					curMap = m
				}
			}
		case tag == "#EXT-X-BYTERANGE":
			if hdr, nextOff, ok := parseHLSByteRange(value, nextRangeOffset); ok {
				curByteRange = hdr
				nextRangeOffset = nextOff
			}
		case strings.HasPrefix(line, "#"):
		case pendingVariant:
			pendingVariant = false
			if address, err := base.Parse(line); err == nil {
				variants = append(variants, streamVariant{url: address, bandwidth: curBandwidth, audioGroup: curAudioGroup})
			}
		default:
			if address, err := base.Parse(line); err == nil {
				list.pieces = append(list.pieces, hlsPiece{
					sequence:  sequence,
					address:   address,
					byteRange: curByteRange,
					key:       curKey,
					initMap:   curMap,
				})
			}
			curByteRange = ""
			sequence++
		}
	}

	if len(variants) > 0 {
		resolveAudio := func(group string) (*url.URL, bool) {
			if group == "" {
				return nil, false
			}
			rends := audioGroups[group]
			if len(rends) == 0 {
				return nil, false
			}
			// A rendition without a URI means audio is muxed into the variant stream itself.
			for _, r := range rends {
				if !r.hasURI && r.isDefault {
					return nil, false
				}
			}
			var best *url.URL
			bestScore := -1
			hasMuxed := false
			for _, r := range rends {
				if !r.hasURI {
					hasMuxed = true
					continue
				}
				score := 0
				if r.isDefault {
					score = 2
				} else if r.autoselect {
					score = 1
				}
				if score > bestScore {
					bestScore, best = score, r.uri
				}
			}
			if best != nil {
				return best, true
			}
			if hasMuxed {
				return nil, false
			}
			return nil, false
		}
		// Prefer the highest-bandwidth muxed variant when available; otherwise pick the
		// highest-bandwidth variant together with its selected audio rendition.
		bestMuxed, bestMuxedBW := -1, int64(-1)
		bestAny, bestAnyBW := -1, int64(-1)
		var bestAnyAudio *url.URL
		for i, v := range variants {
			aud, separate := resolveAudio(v.audioGroup)
			if !separate && v.bandwidth > bestMuxedBW {
				bestMuxed, bestMuxedBW = i, v.bandwidth
			}
			if v.bandwidth > bestAnyBW {
				bestAny, bestAnyBW, bestAnyAudio = i, v.bandwidth, aud
			}
		}
		if bestMuxed >= 0 {
			list.variant = variants[bestMuxed].url
		} else if bestAny >= 0 {
			list.variant = variants[bestAny].url
			list.audioVariant = bestAnyAudio
		}
	}
	return list
}
