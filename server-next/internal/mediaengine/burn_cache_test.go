package mediaengine

import (
	"bytes"
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"

	"github.com/PorticoMediaServer/portico/server-next/internal/playback"
	"github.com/PorticoMediaServer/portico/server-next/internal/streaming"
)

func TestBurnExtractCacheDecouplesAndDeduplicatesRetries(t *testing.T) {
	t.Parallel()
	var cache burnExtractCache
	parentCtx, parentCancel := context.WithCancel(context.Background())
	defer parentCancel()

	key := burnExtractKey{fileID: 42, size: 60 << 30, modifiedNS: 123456789, trackIndex: 3}
	var calls atomic.Int32
	started := make(chan struct{})
	release := make(chan struct{})
	want := []byte("extracted-pgs-mks-bytes")

	extract := func(jobCtx context.Context) ([]byte, error) {
		calls.Add(1)
		close(started)
		select {
		case <-release:
			return want, nil
		case <-jobCtx.Done():
			return nil, jobCtx.Err()
		}
	}

	// Caller 1 starts extraction, then cancels its own request context.
	c1Ctx, c1Cancel := context.WithCancel(context.Background())
	c1Done := make(chan error, 1)
	go func() {
		_, err := cache.getOrExtract(c1Ctx, parentCtx, key, extract)
		c1Done <- err
	}()
	<-started
	c1Cancel()
	if err := <-c1Done; !errors.Is(err, context.Canceled) {
		t.Fatalf("caller 1 err = %v, want context.Canceled", err)
	}

	// Caller 2 retries with the same key: must attach to the still-running job without restarting.
	c2Done := make(chan []byte, 1)
	c2Err := make(chan error, 1)
	go func() {
		data, err := cache.getOrExtract(context.Background(), parentCtx, key, extract)
		c2Done <- data
		c2Err <- err
	}()
	time.Sleep(20 * time.Millisecond)
	close(release)
	if err := <-c2Err; err != nil {
		t.Fatalf("caller 2 err = %v", err)
	}
	if got := <-c2Done; !bytes.Equal(got, want) {
		t.Fatalf("caller 2 data = %q, want %q", got, want)
	}
	if n := calls.Load(); n != 1 {
		t.Fatalf("extractor ran %d times across cancel + retry, want 1", n)
	}

	// Caller 3 hits warm cache immediately.
	got3, err := cache.getOrExtract(context.Background(), parentCtx, key, func(context.Context) ([]byte, error) {
		calls.Add(1)
		return nil, errors.New("should not run on warm cache hit")
	})
	if err != nil || !bytes.Equal(got3, want) {
		t.Fatalf("caller 3 warm cache hit: data=%q err=%v", got3, err)
	}
	if n := calls.Load(); n != 1 {
		t.Fatalf("extractor ran %d times after warm hit, want 1", n)
	}

	// Different mtime or trackIndex misses cache.
	otherKey := key
	otherKey.trackIndex = 4
	got4, err := cache.getOrExtract(context.Background(), parentCtx, otherKey, func(context.Context) ([]byte, error) {
		calls.Add(1)
		return []byte("track-4"), nil
	})
	if err != nil || string(got4) != "track-4" || calls.Load() != 2 {
		t.Fatalf("different trackIndex: data=%q err=%v calls=%d", got4, err, calls.Load())
	}

	// Errors are not cached so subsequent attempts can succeed.
	errKey := burnExtractKey{fileID: 99, size: 100, modifiedNS: 1, trackIndex: 2}
	_, err = cache.getOrExtract(context.Background(), parentCtx, errKey, func(context.Context) ([]byte, error) {
		return nil, errors.New("transient read failure")
	})
	if err == nil {
		t.Fatal("expected error from failing extract")
	}
	recovered, err := cache.getOrExtract(context.Background(), parentCtx, errKey, func(context.Context) ([]byte, error) {
		return []byte("ok"), nil
	})
	if err != nil || string(recovered) != "ok" {
		t.Fatalf("retry after failed extract: data=%q err=%v", recovered, err)
	}
}

func TestClassifyPlanErrorDistinguishesServerAndMediaBlockers(t *testing.T) {
	t.Parallel()
	refused := streaming.ErrDeliveryRefused{Code: streaming.ReasonNoAdmissibleRoute}

	cases := []struct {
		name      string
		rejection streaming.RouteRejection
		wantCode  string
		wantOwner playback.FailureOwner
	}{
		{
			name:      "dolby_vision_reshaping_unavailable",
			rejection: streaming.RouteRejection{Code: streaming.RejectDolbyVision, Detail: "no qualified reshape route"},
			wantCode:  playback.CodeDolbyVisionReshapingUnavailable,
			wantOwner: playback.OwnerServer,
		},
		{
			name:      "source_codec_not_decodable",
			rejection: streaming.RouteRejection{Code: streaming.FailureDecoderMissing, Detail: "vc1"},
			wantCode:  playback.CodeSourceCodecNotDecodable,
			wantOwner: playback.OwnerMedia,
		},
		{
			name:      "encoder_unavailable",
			rejection: streaming.RouteRejection{Code: streaming.RejectServerOutput, Detail: "h264 encoder unavailable"},
			wantCode:  playback.CodeEncoderUnavailable,
			wantOwner: playback.OwnerServer,
		},
		{
			name:      "filter_unavailable",
			rejection: streaming.RouteRejection{Code: "hdr_tone_mapping_filter_unavailable"},
			wantCode:  playback.CodeFilterUnavailable,
			wantOwner: playback.OwnerServer,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			plan := streaming.DeliveryPlan{
				Trace: &streaming.DecisionTrace{
					Routes: []streaming.RouteEvaluation{
						{
							Route:      string(streaming.DeliveryVideoConversion),
							Admissible: false,
							Rejections: []streaming.RouteRejection{tc.rejection},
						},
					},
				},
			}
			err := classifyPlanError(plan, refused)
			prob, ok := playback.ProblemOf(err)
			if !ok {
				t.Fatalf("expected ProblemError, got %T (%v)", err, err)
			}
			if prob.Code != tc.wantCode || prob.Owner != tc.wantOwner {
				t.Fatalf("got code=%s owner=%s, want code=%s owner=%s", prob.Code, prob.Owner, tc.wantCode, tc.wantOwner)
			}
		})
	}
}
