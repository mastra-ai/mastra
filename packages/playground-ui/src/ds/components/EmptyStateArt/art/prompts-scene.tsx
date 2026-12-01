import type { SceneProps } from './scene-style';

export function PromptsScene({ id }: SceneProps) {
  return (
    <>
      <defs>
        <pattern id={`${id}-gh`} patternUnits="userSpaceOnUse" width="1.8" height="1.8" patternTransform="rotate(-30)">
          <line x1="0" y1="0" x2="0" y2="1.8" stroke="var(--detail)" strokeOpacity=".42" strokeWidth=".34" />
        </pattern>
        <radialGradient id={`${id}-gg0`} gradientUnits="userSpaceOnUse" cx="6.2" cy="14.6" r="42.2">
          <stop offset=".2" stopColor="#fff" />
          <stop offset=".9" stopColor="#fff" stopOpacity="0" />
        </radialGradient>
        <mask id={`${id}-gm0`} maskUnits="userSpaceOnUse" x="-400" y="-400" width="800" height="800">
          <rect x="-400" y="-400" width="800" height="800" fill={`url(#${id}-gg0)`} />
        </mask>
      </defs>
      <g className="ground">
        <path
          mask={`url(#${id}-gm0)`}
          d="M-29.2,11.4C-30.3,8.4 -19.7,6.5 -14.9,4.1C-10,1.6 -3.3,-2.3 -0.3,-3.4C2.7,-4.4 1.9,-2.7 3,-2.4C4.2,-2.1 2.3,-3.4 6.4,-1.4C10.5,0.5 20.6,5.7 27.6,9.2C34.5,12.8 47.1,16.8 48.1,19.7C49.1,22.7 38.6,24.6 33.7,27.1C28.9,29.6 22.1,33.5 19.1,34.5C16.2,35.6 16.9,33.9 15.8,33.6C14.7,33.2 16.6,34.5 12.5,32.6C8.4,30.7 -1.7,25.5 -8.7,21.9C-15.7,18.4 -28.2,14.4 -29.2,11.4Z"
          fill={`url(#${id}-gh)`}
        />
      </g>
      <path
        d="M2,-21.5Q0,-22.5 0.4,-24.7L6.7,-54.8Q7.1,-57 7.7,-57L7.8,-57Q8.4,-57 10.4,-56L41.8,-40.3Q43.8,-39.3 43.4,-37.2L37.1,-7Q36.7,-4.9 36.1,-4.8L36,-4.8Q35.4,-4.8 33.4,-5.8Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-23,-8.8Q-23,-11 -21,-12L-2,-21.5Q0,-22.5 2,-21.5L33.4,-5.8Q35.4,-4.8 35.4,-2.6L35.4,15.5Q35.4,17.7 33.4,18.7L14.3,28.2Q12.4,29.2 10.4,28.2L-21,12.5Q-23,11.5 -23,9.3Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-11.5,6.9Q-11.5,8.5 -10.1,9.2L-0.5,14Q0.9,14.7 0.9,13.1L0.9,8.8Q0.9,7.2 -0.5,6.5L-10.1,1.7Q-11.5,1 -11.5,2.6Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-8.8,6.1L-1.8,9.6"
        fill="none"
        stroke="var(--detail)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M1.4,-20Q0,-20.7 -1.4,-20L-18,-11.7Q-19.4,-11 -18,-10.3L10.9,4.2Q12.4,4.9 13.8,4.2L30.4,-4.1Q31.8,-4.8 30.4,-5.5Z"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <clipPath id={`${id}-pc-in0`}>
        <path d="M-19.4,-111L0,-120.7L31.8,-104.8L31.8,-4.8L12.4,4.9L-19.4,-11Z" />
      </clipPath>
      <g clipPath={`url(#${id}-pc-in0)`}>
        <path
          d="M-14.1,-18.3Q-14.1,-18.9 -13.6,-19.1L1.2,-26.6Q1.8,-26.8 2,-26.7L2.1,-26.7Q2.4,-26.5 2.4,-25.9L2.4,0.4Q2.4,1 1.9,1.2L-13,8.7Q-13.5,8.9 -13.8,8.8L-13.9,8.8Q-14.1,8.6 -14.1,8Z"
          fill="var(--face)"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M-5.3,-25.7Q-5.3,-26.3 -4.8,-26.6L-0.5,-28.7Q0,-28.9 0.3,-28.8L0.3,-28.8Q0.6,-28.6 0.6,-28L0.6,-26.2Q0.6,-25.6 0.1,-25.4L-4.1,-23.3Q-4.7,-23 -5,-23.1L-5,-23.2Q-5.3,-23.3 -5.3,-23.9Z"
          fill="var(--face)"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M-0.3,-21.4L-10.9,-16.1M-0.3,-18.3L-8.2,-14.3"
          fill="none"
          stroke="var(--detail)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      </g>
      <clipPath id={`${id}-pc-in1`}>
        <path d="M-19.4,-111L0,-120.7L31.8,-104.8L31.8,-4.8L12.4,4.9L-19.4,-11Z" />
      </clipPath>
      <g clipPath={`url(#${id}-pc-in1)`}>
        <path
          d="M-8.8,-15.6Q-8.8,-16.2 -8.3,-16.5L6.5,-23.9Q7.1,-24.2 7.4,-24L7.4,-24Q7.7,-23.9 7.7,-23.3L7.7,3Q7.7,3.6 7.2,3.9L-7.7,11.3Q-8.2,11.6 -8.5,11.4L-8.6,11.4Q-8.8,11.3 -8.8,10.7Z"
          fill="var(--face)"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M-7.1,-19.5Q-7.1,-20.1 -6.5,-20.4L-2.3,-22.5Q-1.8,-22.8 -1.5,-22.6L-1.4,-22.6Q-1.1,-22.4 -1.1,-21.8L-1.1,-20Q-1.1,-19.4 -1.7,-19.2L-5.9,-17.1Q-6.5,-16.8 -6.7,-16.9L-6.8,-17Q-7.1,-17.1 -7.1,-17.7Z"
          fill="var(--face)"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M5,-18.8L-5.6,-13.5M5,-15.7L-2.9,-11.7"
          fill="none"
          stroke="var(--detail)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      </g>
      <clipPath id={`${id}-pc-in2`}>
        <path d="M-19.4,-111L0,-120.7L31.8,-104.8L31.8,-4.8L12.4,4.9L-19.4,-11Z" />
      </clipPath>
      <g clipPath={`url(#${id}-pc-in2)`}>
        <g className="fail">
          <g className="fx fx-pc-jam">
            <g className="acc">
              <path
                d="M-3.5,-13Q-3.5,-13.6 -3,-13.8L11.8,-21.3Q12.4,-21.5 12.7,-21.4L12.7,-21.4Q13,-21.2 13,-20.6L13,5.7Q13,6.3 12.5,6.6L-2.4,14Q-2.9,14.2 -3.2,14.1L-3.3,14.1Q-3.5,13.9 -3.5,13.3Z"
                fill="var(--face)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d="M3.5,-19.5Q3.5,-20.1 4.1,-20.4L8.3,-22.5Q8.8,-22.8 9.1,-22.6L9.2,-22.6Q9.5,-22.4 9.5,-21.8L9.5,-20Q9.5,-19.4 8.9,-19.2L4.7,-17.1Q4.2,-16.8 3.9,-16.9L3.8,-17Q3.5,-17.1 3.5,-17.7Z"
                fill="var(--face)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d="M10.3,-16.1L-0.3,-10.8M10.3,-13L2.4,-9"
                fill="none"
                stroke="var(--detail)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            </g>
          </g>
        </g>
        <g className="okonly">
          <g className="fx fx-pc-rise">
            <g className="acc">
              <path
                d="M-3.5,-13Q-3.5,-13.6 -3,-13.8L11.8,-21.3Q12.4,-21.5 12.7,-21.4L12.7,-21.4Q13,-21.2 13,-20.6L13,5.7Q13,6.3 12.5,6.6L-2.4,14Q-2.9,14.2 -3.2,14.1L-3.3,14.1Q-3.5,13.9 -3.5,13.3Z"
                fill="var(--face)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d="M3.5,-19.5Q3.5,-20.1 4.1,-20.4L8.3,-22.5Q8.8,-22.8 9.1,-22.6L9.2,-22.6Q9.5,-22.4 9.5,-21.8L9.5,-20Q9.5,-19.4 8.9,-19.2L4.7,-17.1Q4.2,-16.8 3.9,-16.9L3.8,-17Q3.5,-17.1 3.5,-17.7Z"
                fill="var(--face)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d="M10.3,-16.1L-0.3,-10.8M10.3,-13L2.4,-9"
                fill="none"
                stroke="var(--detail)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            </g>
          </g>
        </g>
      </g>
      <clipPath id={`${id}-pc-in3`}>
        <path d="M-19.4,-111L0,-120.7L31.8,-104.8L31.8,-4.8L12.4,4.9L-19.4,-11Z" />
      </clipPath>
      <g clipPath={`url(#${id}-pc-in3)`}>
        <path
          d="M1.8,-10.3Q1.8,-10.9 2.3,-11.2L17.1,-18.6Q17.7,-18.9 18,-18.7L18,-18.7Q18.3,-18.6 18.3,-18L18.3,8.3Q18.3,8.9 17.8,9.2L2.9,16.6Q2.4,16.9 2.1,16.8L2,16.7Q1.8,16.6 1.8,16Z"
          fill="var(--face)"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M1.8,-13.3Q1.8,-13.9 2.3,-14.2L6.5,-16.3Q7.1,-16.6 7.4,-16.4L7.4,-16.4Q7.7,-16.3 7.7,-15.7L7.7,-13.9Q7.7,-13.3 7.2,-13L2.9,-10.9Q2.4,-10.6 2.1,-10.7L2,-10.8Q1.8,-10.9 1.8,-11.5Z"
          fill="var(--face)"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M15.6,-13.5L5,-8.2M15.6,-10.4L7.7,-6.4"
          fill="none"
          stroke="var(--detail)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      </g>
      <clipPath id={`${id}-pc-in4`}>
        <path d="M-19.4,-111L0,-120.7L31.8,-104.8L31.8,-4.8L12.4,4.9L-19.4,-11Z" />
      </clipPath>
      <g clipPath={`url(#${id}-pc-in4)`}>
        <path
          d="M7.1,-7.7Q7.1,-8.3 7.6,-8.5L22.4,-16Q23,-16.2 23.3,-16.1L23.3,-16.1Q23.6,-15.9 23.6,-15.3L23.6,11Q23.6,11.6 23.1,11.9L8.2,19.3Q7.7,19.5 7.4,19.4L7.4,19.4Q7.1,19.2 7.1,18.6Z"
          fill="var(--face)"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M12.4,-13.3Q12.4,-13.9 12.9,-14.2L17.1,-16.3Q17.7,-16.6 18,-16.4L18,-16.4Q18.3,-16.3 18.3,-15.7L18.3,-13.9Q18.3,-13.3 17.8,-13L13.5,-10.9Q13,-10.6 12.7,-10.7L12.7,-10.8Q12.4,-10.9 12.4,-11.5Z"
          fill="var(--face)"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M21,-10.8L10.3,-5.5M21,-7.7L13,-3.7"
          fill="none"
          stroke="var(--detail)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      </g>
      <g className="okonly">
        <g className="fx fx-pc-out">
          <g className="acc">
            <path
              d="M-3.5,-13Q-3.5,-13.6 -3,-13.8L11.8,-21.3Q12.4,-21.5 12.7,-21.4L12.7,-21.4Q13,-21.2 13,-20.6L13,5.7Q13,6.3 12.5,6.6L-2.4,14Q-2.9,14.2 -3.2,14.1L-3.3,14.1Q-3.5,13.9 -3.5,13.3Z"
              fill="var(--face)"
              stroke="var(--line)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
            <path
              d="M3.5,-19.5Q3.5,-20.1 4.1,-20.4L8.3,-22.5Q8.8,-22.8 9.1,-22.6L9.2,-22.6Q9.5,-22.4 9.5,-21.8L9.5,-20Q9.5,-19.4 8.9,-19.2L4.7,-17.1Q4.2,-16.8 3.9,-16.9L3.8,-17Q3.5,-17.1 3.5,-17.7Z"
              fill="var(--face)"
              stroke="var(--line)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
            <path
              d="M10.3,-16.1L-0.3,-10.8M10.3,-13L2.4,-9"
              fill="none"
              stroke="var(--detail)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          </g>
        </g>
      </g>
      <g className="fail">
        <g className="fx fx-pc-hit">
          <g className="acc">
            <path
              d="M0.8,-5L4.2,-4.4M-0.5,-3.3L3.3,0.7M-2.7,-2.6L-2.8,0.3M-5,-3.4L-8.9,0.4M-6.1,-5.2L-9.6,-4.7M-5.6,-7.2L-10.8,-9.8M-3.8,-8.5L-4.9,-11.3M-1.4,-8.4L0.8,-13.1M0.4,-7.1L3.5,-8.5"
              fill="none"
              stroke="var(--line)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          </g>
        </g>
      </g>
    </>
  );
}
