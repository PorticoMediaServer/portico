package relayproto

import (
	"encoding/binary"
	"fmt"
	"io"
	"net/netip"
)

// maxViewerAddr is the longest viewer address and port a FrameOpen may carry.
const maxViewerAddr = 64

type rawFrame struct {
	typ       FrameType
	streamID  uint32
	inlineLen uint8
	inline    [8]byte
	extra     []byte
}

func (f *rawFrame) payload() []byte {
	if f.extra != nil {
		return f.extra
	}
	if f.inlineLen > 0 {
		return f.inline[:f.inlineLen]
	}
	return nil
}

func makeWindowUpdateFrame(streamID, delta uint32) rawFrame {
	f := rawFrame{typ: FrameWindowUpdate, streamID: streamID, inlineLen: 4}
	binary.BigEndian.PutUint32(f.inline[:4], delta)
	return f
}

func makeCloseFrame(streamID uint32, flag uint8) rawFrame {
	f := rawFrame{typ: FrameClose, streamID: streamID, inlineLen: 1}
	f.inline[0] = flag
	return f
}

func makeControlFrame(typ FrameType, streamID uint32, payload []byte) rawFrame {
	f := rawFrame{typ: typ, streamID: streamID}
	if len(payload) <= len(f.inline) {
		f.inlineLen = uint8(len(payload))
		copy(f.inline[:], payload)
	} else {
		f.extra = append([]byte(nil), payload...)
	}
	return f
}

func (s *Session) incCtrlActiveLocked() {
	s.ctrlActive++
	s.ctrlPending.Add(1)
}

func (s *Session) decCtrlActiveLocked() {
	s.ctrlActive--
	s.ctrlPending.Add(-1)
	if s.ctrlActive == 0 && s.ctrlDrained != nil {
		close(s.ctrlDrained)
		s.ctrlDrained = nil
	}
}

func (s *Session) beginControl() {
	s.ctrlMu.Lock()
	s.incCtrlActiveLocked()
	s.ctrlMu.Unlock()
}

func (s *Session) endControl() {
	s.ctrlMu.Lock()
	s.decCtrlActiveLocked()
	s.ctrlMu.Unlock()
}

func (s *Session) waitControlDrained() error {
	for s.ctrlPending.Load() > 0 {
		s.ctrlMu.Lock()
		if s.ctrlActive == 0 {
			s.ctrlMu.Unlock()
			return nil
		}
		if s.ctrlDrained == nil {
			s.ctrlDrained = make(chan struct{})
		}
		drained := s.ctrlDrained
		s.ctrlMu.Unlock()
		select {
		case <-drained:
		case <-s.done:
			return ErrSessionClosed
		}
	}
	return nil
}

func (s *Session) enqueueControl(f rawFrame) {
	s.ctrlMu.Lock()
	if len(s.ctrlQueue) >= maxCtrlQueue {
		s.ctrlMu.Unlock()
		_ = s.shutdown(ErrProtocol, false)
		return
	}
	s.ctrlQueue = append(s.ctrlQueue, f)
	s.incCtrlActiveLocked()
	s.ctrlMu.Unlock()
	select {
	case s.ctrlNotify <- struct{}{}:
	default:
	}
}

func (s *Session) ctrlLoop() {
	for {
		select {
		case <-s.done:
			return
		case <-s.ctrlNotify:
			for {
				s.ctrlMu.Lock()
				if len(s.ctrlQueue) == 0 {
					s.ctrlMu.Unlock()
					break
				}
				f := s.ctrlQueue[0]
				s.ctrlQueue[0] = rawFrame{}
				s.ctrlQueue = s.ctrlQueue[1:]
				if len(s.ctrlQueue) == 0 {
					s.ctrlQueue = s.ctrlQueue[:0]
				}
				s.ctrlMu.Unlock()

				err := s.writeFrameRaw(f.typ, f.streamID, f.payload())

				s.ctrlMu.Lock()
				s.decCtrlActiveLocked()
				s.ctrlMu.Unlock()

				if err != nil {
					_ = s.shutdown(err, false)
					return
				}
			}
		}
	}
}

// writeFrame writes a single mux frame with header and payload combined into one conn.Write.
// Control frames take priority over FrameData.
func (s *Session) writeFrame(typ FrameType, streamID uint32, payload []byte) error {
	if typ == FrameData {
		return s.writeDataFrame(streamID, payload)
	}
	return s.writeControlFrame(typ, streamID, payload)
}

func (s *Session) writeControlFrame(typ FrameType, streamID uint32, payload []byte) error {
	s.beginControl()
	defer s.endControl()
	return s.writeFrameRaw(typ, streamID, payload)
}

func (s *Session) writeDataFrame(streamID uint32, payload []byte) error {
	if len(payload) > MaxFramePayload {
		return fmt.Errorf("%w: frame payload %d exceeds %d", ErrProtocol, len(payload), MaxFramePayload)
	}

	s.dataWriteMu.Lock()
	defer s.dataWriteMu.Unlock()

	if err := s.waitControlDrained(); err != nil {
		return err
	}
	return s.writeFrameRaw(FrameData, streamID, payload)
}

func (s *Session) writeFrameRaw(typ FrameType, streamID uint32, payload []byte) error {
	if len(payload) > MaxFramePayload {
		return fmt.Errorf("%w: frame payload %d exceeds %d", ErrProtocol, len(payload), MaxFramePayload)
	}
	n := FrameHeaderSize + len(payload)
	if n <= FrameHeaderSize+MaxPingPayload {
		bp := getCtrlWriteBuf()
		buf := bp[:n]
		buf[0] = byte(typ)
		binary.BigEndian.PutUint32(buf[1:5], streamID)
		binary.BigEndian.PutUint32(buf[5:9], uint32(len(payload)))
		if len(payload) > 0 {
			copy(buf[FrameHeaderSize:], payload)
		}
		s.writeMu.Lock()
		_, err := s.conn.Write(buf)
		s.writeMu.Unlock()
		putCtrlWriteBuf(bp)
		return err
	}

	bp := getWriteBuf()
	buf := bp[:n]
	buf[0] = byte(typ)
	binary.BigEndian.PutUint32(buf[1:5], streamID)
	binary.BigEndian.PutUint32(buf[5:9], uint32(len(payload)))
	copy(buf[FrameHeaderSize:], payload)

	s.writeMu.Lock()
	_, err := s.conn.Write(buf)
	s.writeMu.Unlock()
	putWriteBuf(bp)
	return err
}

func (s *Session) readLoop() {
	var hdr [FrameHeaderSize]byte
	var ctrlScratch [MaxPingPayload]byte
	for {
		if _, err := io.ReadFull(s.conn, hdr[:]); err != nil {
			_ = s.shutdown(err, false)
			return
		}
		typ := FrameType(hdr[0])
		streamID := binary.BigEndian.Uint32(hdr[1:5])
		length := binary.BigEndian.Uint32(hdr[5:9])
		if length > MaxFramePayload {
			_ = s.shutdown(ErrProtocol, false)
			return
		}
		if typ == FrameData {
			if length == 0 {
				s.markRecv()
				continue
			}
			var chunk dataChunk
			var payload []byte
			if length <= smallChunkSize {
				sp := getSmallPayloadBuf()
				payload = sp[:length]
				chunk = dataChunk{small: sp, end: int(length)}
			} else {
				lp := getLargePayloadBuf()
				payload = lp[:length]
				chunk = dataChunk{large: lp, end: int(length)}
			}
			if _, err := io.ReadFull(s.conn, payload); err != nil {
				chunk.release()
				_ = s.shutdown(err, false)
				return
			}
			s.markRecv()
			st := s.getStream(streamID)
			if st == nil {
				chunk.release()
				continue
			}
			if err := st.pushChunk(chunk); err != nil {
				s.resetStream(st, err)
			}
			continue
		}

		var payload []byte
		var largeScratch *[MaxFramePayload]byte
		if length > 0 {
			if length <= uint32(len(ctrlScratch)) {
				payload = ctrlScratch[:length]
			} else {
				largeScratch = getLargePayloadBuf()
				payload = largeScratch[:length]
			}
			if _, err := io.ReadFull(s.conn, payload); err != nil {
				if largeScratch != nil {
					putLargePayloadBuf(largeScratch)
				}
				_ = s.shutdown(err, false)
				return
			}
		}
		s.markRecv()
		err := s.handleControlFrame(typ, streamID, payload)
		if largeScratch != nil {
			putLargePayloadBuf(largeScratch)
		}
		if err != nil {
			_ = s.shutdown(err, false)
			return
		}
	}
}

func (s *Session) handleControlFrame(typ FrameType, streamID uint32, payload []byte) error {
	switch typ {
	case FrameOpen:
		return s.handleOpen(streamID, payload)
	case FrameWindowUpdate:
		if len(payload) != 4 {
			return ErrProtocol
		}
		delta := binary.BigEndian.Uint32(payload)
		if delta == 0 {
			return ErrProtocol
		}
		if st := s.getStream(streamID); st != nil {
			if err := st.addSendWindow(int64(delta)); err != nil {
				return err
			}
		}
		return nil
	case FrameClose:
		rst := len(payload) > 0 && payload[0] == closeFlagRST
		if st := s.getStream(streamID); st != nil {
			st.handlePeerClose(rst)
		}
		return nil
	case FramePing:
		if len(payload) > MaxPingPayload {
			return ErrProtocol
		}
		s.enqueueControl(makeControlFrame(FramePong, 0, payload))
		return nil
	case FramePong:
		if len(payload) == 8 {
			seq := binary.BigEndian.Uint64(payload)
			s.mu.Lock()
			if ch, ok := s.pings[seq]; ok {
				delete(s.pings, seq)
				close(ch)
			}
			s.mu.Unlock()
		}
		return nil
	case FrameGoAway:
		return ErrSessionClosed
	default:
		return ErrProtocol
	}
}

func (s *Session) handleOpen(streamID uint32, payload []byte) error {
	// Clients initiate odd stream IDs and servers initiate even stream IDs; reject peers
	// attempting to open stream IDs from the local parity space (which would collide with nextID).
	if streamID == 0 || (streamID%2 == 1) == s.client {
		return ErrProtocol
	}
	if s.acceptCh == nil {
		s.enqueueControl(makeCloseFrame(streamID, closeFlagRST))
		return nil
	}
	initWin, maxWin := s.initStreamWindows()
	st := newStream(s, streamID, initWin, maxWin)
	if len(payload) > 0 && len(payload) <= maxViewerAddr {
		// One that cannot be read is no address, not a broken session.
		st.viewer, _ = netip.ParseAddrPort(string(payload))
	}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	if _, exists := s.streams[streamID]; exists || len(s.streams) >= s.cfg.MaxStreams {
		s.mu.Unlock()
		s.enqueueControl(makeCloseFrame(streamID, closeFlagRST))
		return nil
	}
	s.streams[streamID] = st
	boost := s.initialWindowBoostLocked(st)
	s.mu.Unlock()

	select {
	case s.acceptCh <- st:
		if boost > 0 {
			s.enqueueControl(makeWindowUpdateFrame(streamID, boost))
		}
	default:
		s.removeStream(streamID)
		st.forceClose(ErrStreamReset)
		s.enqueueControl(makeCloseFrame(streamID, closeFlagRST))
	}
	return nil
}
