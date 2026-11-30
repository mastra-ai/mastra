import { s } from './scene-style';
import type { SceneProps } from './scene-style';

export function BrowsersScene({ id }: SceneProps) {
  return (
    <>
      <defs>
        <pattern
          id={`${id}-bw-gh`}
          patternUnits="userSpaceOnUse"
          width="1.8"
          height="1.8"
          patternTransform="rotate(-30)"
        >
          <line x1="0" y1="0" x2="0" y2="1.8" stroke="var(--detail)" strokeOpacity=".42" strokeWidth=".34" />
        </pattern>
        <radialGradient id={`${id}-bw-gg`} gradientUnits="userSpaceOnUse" cx="-6" cy="37" r="52">
          <stop offset=".2" stopColor="#fff" />
          <stop offset=".9" stopColor="#fff" stopOpacity="0" />
        </radialGradient>
        <mask id={`${id}-bw-gm`} maskUnits="userSpaceOnUse" x="-400" y="-400" width="800" height="800">
          <rect x="-400" y="-400" width="800" height="800" fill={`url(#${id}-bw-gg)`} />
        </mask>
      </defs>
      <g className="ground">
        <path mask={`url(#${id}-bw-gm)`} d="M-34,5L58,51L22,69L-70,23Z" fill={`url(#${id}-bw-gh)`} />
      </g>
      <path
        d="M-31,-29.5Q-31,-32.5 -28,-31L30,-2Q33,-0.5 33,2.5L33,46.5Q33,49.5 30,48L-28,19Q-31,17.5 -31,14.5Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-35.1,-28.6L-30.1,-31.1M27.1,2.5L32.1,0M27.1,50.7L32.1,48.2"
        fill="none"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-32,-27.4L-30.5,-30.8Q-30,-31.4 -28.8,-30.8L-12.2,-22.5Q-11,-21.9 -10.5,-20.8L-9,-15.9"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-27,-27.5L-15,-21.5"
        fill="none"
        stroke="var(--detail)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-36,-27Q-36,-30 -33,-28.5L25,0.5Q28,2 28,5L28,49Q28,52 25,50.5L-33,21.5Q-36,20 -36,17Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-36,-20L28,12"
        fill="none"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-32.7,-23.2Q-32.7,-24.5 -31.5,-23.8Q-30.3,-23.2 -30.3,-22Q-30.3,-20.8 -31.5,-21.4Q-32.7,-22 -32.7,-23.2Z"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-28.7,-21.2Q-28.7,-22.5 -27.5,-21.8Q-26.3,-21.2 -26.3,-20Q-26.3,-18.8 -27.5,-19.4Q-28.7,-20 -28.7,-21.2Z"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-24.7,-19.2Q-24.7,-20.5 -23.5,-19.8Q-22.3,-19.2 -22.3,-18Q-22.3,-16.8 -23.5,-17.4Q-24.7,-18 -24.7,-19.2Z"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-16,-14.9Q-16,-17.4 -13.5,-16.1L19.5,0.4Q22,1.6 22,4.1L22,4.1Q22,6.6 19.5,5.4L-13.5,-11.1Q-16,-12.4 -16,-14.9Z"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-11.5,-12.6L8,-2.9"
        fill="none"
        stroke="var(--detail)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-32,-13.2Q-32,-15 -30.2,-14.1L22.2,12.1Q24,13 24,14.8L24,44.2Q24,46 22.2,45.1L-30.2,18.9Q-32,18 -32,16.2Z"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-27,-6.5L-6,4M-27,-2L4,13.5M-27,1.5L0,15M-27,13.5L-10,22M-27,17L-14,23.5"
        fill="none"
        stroke="var(--detail)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M0,20.2Q0,19 1.2,19.6L13.8,25.9Q15,26.5 15,27.7L15,36.3Q15,37.5 13.8,36.9L1.2,30.6Q0,30 0,28.8Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <g className="acc">
        <g className="lamp" style={s({ '--delay': '-0.4s' })}>
          <path
            d="M17.2,1.7Q17.2,0.4 18.5,1Q19.8,1.7 19.8,3Q19.8,4.3 18.5,3.6Q17.2,3 17.2,1.7Z"
            fill="var(--line)"
            stroke="none"
          />
        </g>
      </g>
      <g className="okonly">
        <g className="acc">
          <path
            d="M-19.2,11.4Q-19.2,6.2 -14,8.8Q-8.8,11.4 -8.8,16.6Q-8.8,21.8 -14,19.2Q-19.2,16.6 -19.2,11.4Z"
            fill="var(--face)"
            stroke="var(--line)"
            strokeWidth="1"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
          <path d="M-15.6,10.8L-11.4,15.3L-15.6,15.6Z" fill="var(--line)" stroke="none" />
        </g>
        <g className="acc bob" style={s({ '--shift': '-14px -3px', '--dur': '3.2s', '--delay': '-0.8s' })}>
          <path
            d="M6,12L6,21L8.3,18.9L10,22.6L11.6,21.9L10,18.3L13,18.1Z"
            fill="var(--face)"
            stroke="var(--line)"
            strokeWidth="1"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
        </g>
      </g>
      <g className="fail">
        <g className="acc">
          <path
            d="M-10,5L-2,19M-2,9L-10,15"
            fill="none"
            stroke="var(--line)"
            strokeWidth="1"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
        </g>
      </g>
    </>
  );
}
