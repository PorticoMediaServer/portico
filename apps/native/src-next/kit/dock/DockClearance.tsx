import React, {createContext, useCallback, useContext, useLayoutEffect, useRef, useState, type ReactNode} from 'react';

const Clearance = createContext(0);
const TVTopRightClearance = createContext(0);
type Report = (owner: object, topFromBottom: number, tvTopRightWidth: number) => () => void;
const Reporter = createContext<Report | undefined>(undefined);

/** Occupied paint geometry only, under the shell's existing authority key. */
export function DockClearanceProvider({children}: {children: ReactNode}) {
  const [paint, setPaint] = useState<{owner?: object; top: number; tvTopRight: number}>({top: 0, tvTopRight: 0});
  const report = useCallback<Report>((owner, top, tvTopRight) => {
    const entry = {owner, top, tvTopRight};
    setPaint(entry);
    return () => setPaint(current => current === entry ? {top: 0, tvTopRight: 0} : current);
  }, []);
  return <Reporter.Provider value={report}><Clearance.Provider value={paint.top}><TVTopRightClearance.Provider value={paint.tvTopRight}>{children}</TVTopRightClearance.Provider></Clearance.Provider></Reporter.Provider>;
}

/** Report the retained drawn bar, including its ordinary exit, not playback state. */
export function useDockClearanceReport(topFromBottom: number, tvTopRightWidth = 0) {
  const report = useContext(Reporter), owner = useRef({});
  useLayoutEffect(() => report?.(owner.current, topFromBottom, tvTopRightWidth), [report, topFromBottom, tvTopRightWidth]);
}
export function useDockClearance(): number {return useContext(Clearance);}
/** Width (px) reserved in the TV top-right corner while the floating Now Playing pill is shown. */
export function useTVDockClearance(): number {return useContext(TVTopRightClearance);}
