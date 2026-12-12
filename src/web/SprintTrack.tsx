import type { Outcome } from "../shared/api.js";

export function Racer({ team }: { team: Outcome }) {
    const [paint, light, shade] = team === "yes" ? ["#9565ff", "#dac3ff", "#5833ae"] : ["#ff632e", "#ffba62", "#ae2d2b"];
    return (
        <g shapeRendering="crispEdges">
            <path fill="#0c0a23" d="M1 43h164v6H1zM4 13h40v6H30v5h26v-6h10v-6h31v5h8v6h10v3h23v3h14v5h9v5h8v6H5z" />
            <path fill={shade} d="M5 22h48v-5h12v-5h31v6h11v5h13v3h18v4h13v4h11v9H6z" />
            <path fill={paint} d="M5 15h34v3H22v9h37v-5h46v3h13v3h21v4h13v4h10v4H6z" />
            <path fill={light} d="M1 11h40v4H1zM52 22h6v-5h8v-6h29v4H68v5H58v5h-6zM105 23h12v3h21v3h-21v-2h-12zM10 25h34v3H10z" />
            <path fill="#231c53" d="M63 23v-5h8v-3h10v8zM85 15h10v4h8v4H85zM48 30h25l-8 7H48z" />
            <path fill="#73e8ff" d="M85 15h9v3h-9zM66 21h5v-4h5v6H66z" />
            <path fill="#fff3cd" d="M142 32h12v3h5v3h-10zM78 29h7l-6 10h-7zM88 29h7l-6 10h-7z" />
            <path fill="#ff344e" d="M4 29h12v5H4z" />
            <path fill={light} d="M52 41h61v2H52zM144 40h22v3h-22z" />
            {[32, 127].map(x => <g key={x} transform={`translate(${x} 41)`}>
                <path fill="#08081c" d="M-14 -7h4v-5h20v5h4V7h-4v5h-20V7h-4z" />
                <path fill="#887f9d" d="M-8 -4h3v-4H5v4h3v8H5v4H-5V4h-3z" />
                <path fill="#231f40" d="M-5 -4H5V4H-5z" />
                <path fill={light} d="M-3 -2h6v4h-6z" />
            </g>)}
        </g>
    );
}

export function SprintTrack({ progress, result, paused }: { progress: number; result?: Outcome | "invalid" | null; paused: boolean }) {
    const moving = progress > 0 && !result;
    return (
        <svg viewBox="0 0 760 386" className={`sprint-scene ${moving ? "moving" : ""} ${paused ? "paused" : ""}`} role="img" aria-label="Comet in purple and Volt in orange on the simulated sprint track">
            <defs>
                <linearGradient id="dusk" x2="0" y2="1">
                    <stop stopColor="#22134f"/><stop offset=".48" stopColor="#7233ad"/><stop offset=".84" stopColor="#fa6175"/><stop offset="1" stopColor="#ffba6b"/>
                </linearGradient>
                <linearGradient id="sunset" x2="0" y2="1">
                    <stop stopColor="#fff5a8"/><stop offset="1" stopColor="#ff865b"/>
                </linearGradient>
                <pattern id="finish" width="18" height="18" patternUnits="userSpaceOnUse"><path fill="#d4cce6" d="M0 0h9v9H0zM9 9h9v9H9z"/></pattern>
                <pattern id="lights" width="10" height="12" patternUnits="userSpaceOnUse"><path fill="#bb79dc" d="M2 3h4v5H2z"/></pattern>
                <pattern id="curb" width="46" height="8" patternUnits="userSpaceOnUse"><path fill="#fcb7b3" d="M0 0h23v8H0z"/><path fill="#ce4c67" d="M23 0h23v8H23z"/></pattern>
            </defs>
            <path fill="url(#dusk)" d="M0 0H760V222H0z"/>
            {Array.from({ length: 60 }, (_, i) => <rect key={i} x={(87*i*i+79*i+31)%759} y={(i*37+7)%112} width={i%8 ? 2 : 3} height={i%8 ? 2 : 3} fill="#fce2ff" opacity={0.3+(i%6)/10}/>)}
            <circle cx="503" cy="127" r="95" fill="#ff9b72" opacity=".14"/>
            <circle cx="503" cy="127" r="79" fill="url(#sunset)"/>
            <path fill="#fe7b7f" d="M419 110h166v3H419zM417 121h168v4H417zM420 134h165v5H420zM420 149h165v7H420zM427 167h153v8H427z"/>
            <path fill="#ed95e3" opacity=".5" d="M151 72h68v-6h24v-5h41v6h16v6h56v4H151zM604 91h57v-6h30v-6h36v6h36v9H604zM14 118h184v-5h-55v-6h-37v4H67v4H14z"/>
            <g shapeRendering="crispEdges">
                <path fill="#a052a5" d="M0 157l132-39 51 24 74-23 96 53 89-29 36 18 115-49 57 42 110-51v115H0z"/>
                <path fill="#663998" d="M0 127l101 25 128-17 74 35 50-16 82 27 93-17 81-31 63 21 88-19v89H0z"/>
                {Array.from({length: 33}, (_, i) => {
                    const h = Math.round((0.2+Math.abs(i-20)*.048)*(38+(i*47)%93));
                    return <g key={i} transform={`translate(${i * 24} ${206-h})`}>
                        <rect width="25" height={h} fill={i%3 ? "#342054" : "#462573"}/>
                        <rect x="4" y="5" width="16" height={Math.max(1,h-8)} fill="url(#lights)" opacity={i%4 ? ".35" : ".75"}/>
                        {i%4===0 && <path d="M8 0v-7h4v-19h2v19h4v7" fill="#301e5a"/>}
                    </g>;
                })}
                <path fill="#1d143c" d="M0 186h150v-7h20v7h63v-4h81v13h134v-4h116v-9h84v4h112v39H0z"/>
                {[36, 308, 638].map(x=><g key={x} transform={`translate(${x} 0)`}>
                    <path d="M0 204V128h2v76zM-22 115h45v16h-45z" fill="#1c122e"/>
                    <path fill="#fff2c8" d="M-19 118h7v4h-7zM-9 118h7v4h-7zM1 118h7v4H1zM11 118h8v4h-8zM-19 124h38v3h-38z"/>
                </g>)}
                <path fill="#59406d" d="M0 199h760v5H0zM0 210h760v4H0z"/>
                <path fill="#2b253f" d="M0 218h760v168H0z"/>
                <path fill="#18152b" d="M0 218h760v11H0zM0 361h760v25H0z"/>
                <path fill="url(#curb)" d="M0 210h760v8H0zM0 365h760v8H0z"/>
                <path stroke="#796a90" strokeWidth="3" strokeDasharray="26 16" d="M0 292h760"/>
                <path fill="url(#finish)" d="M684 218h36v144h-36z"/>
                <path fill="#f9edf0" d="M684 135h4v83h-4z"/>
                <path fill="#17112f" d="M688 135h54v36h-54z"/>
                <path fill="url(#finish)" d="M688 135h54v36h-54z"/>
            </g>
            {(["yes", "no"] as const).map((team, i) => {
                const wave = Math.sin(progress * Math.PI * 6) * (i ? -1 : 1);
                const x = result ? (result === "invalid" ? 525 : result === team ? 552 : 483) : 34 + progress * 423 + wave * 26;
                return <g key={team} className="racer" style={{ transform: `translate(${x}px,${226+i*70}px)` }}>
                    <path className="speed" stroke={i ? "#ff8248" : "#bf9bff"} strokeWidth="3" d="M-41 30h35m-47 8h44m-27 7h30"/>
                    <Racer team={team}/>
                </g>;
            })}
        </svg>
    );
}
