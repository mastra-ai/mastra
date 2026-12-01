import type { SceneProps } from './scene-style';

export function ExperimentsScene({ id }: SceneProps) {
  return (
    <>
      <defs>
        <pattern id={`${id}-gh`} patternUnits="userSpaceOnUse" width="1.8" height="1.8" patternTransform="rotate(-30)">
          <line x1="0" y1="0" x2="0" y2="1.8" stroke="var(--detail)" strokeOpacity=".42" strokeWidth=".34" />
        </pattern>
        <radialGradient id={`${id}-gg0`} gradientUnits="userSpaceOnUse" cx="-4.9" cy="3.8" r="16.8">
          <stop offset=".2" stopColor="#fff" />
          <stop offset=".9" stopColor="#fff" stopOpacity="0" />
        </radialGradient>
        <mask id={`${id}-gm0`} maskUnits="userSpaceOnUse" x="-400" y="-400" width="800" height="800">
          <rect x="-400" y="-400" width="800" height="800" fill={`url(#${id}-gg0)`} />
        </mask>
        <radialGradient id={`${id}-gg1`} gradientUnits="userSpaceOnUse" cx="33.2" cy="22.8" r="16.8">
          <stop offset=".2" stopColor="#fff" />
          <stop offset=".9" stopColor="#fff" stopOpacity="0" />
        </radialGradient>
        <mask id={`${id}-gm1`} maskUnits="userSpaceOnUse" x="-400" y="-400" width="800" height="800">
          <rect x="-400" y="-400" width="800" height="800" fill={`url(#${id}-gg1)`} />
        </mask>
      </defs>
      <g className="ground">
        <path
          mask={`url(#${id}-gm0)`}
          d="M-15.1,4.4C-14.9,3.5 -11.5,2.5 -9.6,1.4C-7.7,0.4 -5.3,-1.3 -3.7,-1.6C-2.2,-2 -1.3,-1 -0.1,-0.6C1.1,-0.3 2.1,0 3.4,0.6C4.7,1.1 6.3,2.1 7.7,2.9C9.1,3.7 12.1,4.2 11.9,5.1C11.6,6 8.2,7.1 6.3,8.1C4.5,9.1 2.1,10.8 0.5,11.1C-1.1,11.5 -1.9,10.5 -3.1,10.2C-4.3,9.8 -5.3,9.5 -6.6,9C-8,8.4 -9.5,7.4 -10.9,6.6C-12.3,5.9 -15.3,5.3 -15.1,4.4Z"
          fill={`url(#${id}-gh)`}
        />
        <path
          mask={`url(#${id}-gm1)`}
          d="M22.9,23.4C23.1,22.5 26.5,21.5 28.4,20.5C30.3,19.4 32.7,17.7 34.3,17.4C35.9,17 36.7,18 37.9,18.4C39.1,18.7 40.1,19 41.4,19.6C42.7,20.2 44.3,21.1 45.7,21.9C47.1,22.7 50.1,23.3 49.9,24.1C49.7,25 46.3,26.1 44.4,27.1C42.5,28.1 40.1,29.8 38.5,30.2C36.9,30.5 36.1,29.5 34.9,29.2C33.7,28.8 32.7,28.6 31.4,28C30.1,27.4 28.5,26.4 27.1,25.6C25.7,24.9 22.7,24.3 22.9,23.4Z"
          fill={`url(#${id}-gh)`}
        />
      </g>
      <path
        d="M-8.8,-19.6Q-8.8,-21.8 -6.9,-22.8L-5.5,-23.5Q-3.5,-24.5 -2.3,-23.9L-2.1,-23.8Q-0.9,-23.2 -0.9,-21L-0.9,0.9Q-0.9,3.1 -2.9,4.1L-4.2,4.8Q-6.2,5.7 -7.4,5.1L-7.6,5Q-8.8,4.4 -8.8,2.2Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-2.7,-22.3L-4.4,-21.4Q-6.2,-20.5 -8,-21.4L-7.1,-20.9"
        fill="none"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-1.5,-15.4A3.3 1.6 0 0 1 5.1,-15.4L5.1,2.1A3.3 1.6 0 0 1 -1.5,2.1Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M6.4,-11.4A3.3 1.6 0 0 1 13,-11.4L13,6.1A3.3 1.6 0 0 1 6.4,6.1Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M14.4,-7.5A3.3 1.6 0 0 1 21,-7.5L21,10A3.3 1.6 0 0 1 14.4,10Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M22.3,-3.5A3.3 1.6 0 0 1 28.9,-3.5L28.9,14A3.3 1.6 0 0 1 22.3,14Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-11.5,-18.8Q-11.5,-20.5 -9.5,-21.5L-2.9,-24.8Q-0.9,-25.8 1.1,-24.8L37.8,-6.5Q39.8,-5.5 39.8,-3.8L39.8,-3.4Q39.8,-1.7 37.8,-0.7L31.1,2.6Q29.2,3.6 27.2,2.6L-9.5,-15.8Q-11.5,-16.8 -11.5,-18.5Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M38,-4.6L30.9,-1.1Q29.2,-0.2 27.4,-1.1L-9.7,-19.6"
        fill="none"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-1.5,-37.9A3.3 1.6 0 0 1 5.1,-37.9L5.1,-19.2A3.3 1.6 0 0 1 -1.5,-19.2Z"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-0.8,-29.2A2.6 1.3 0 0 1 4.4,-29.2L4.4,-19.2A2.6 1.3 0 0 1 -0.8,-19.2Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="1.8"
        cy="-29.2"
        rx="2.6"
        ry="1.3"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="1.8"
        cy="-37.9"
        rx="3.3"
        ry="1.6"
        fill="none"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M6.4,-34A3.3 1.6 0 0 1 13,-34L13,-15.2A3.3 1.6 0 0 1 6.4,-15.2Z"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M7.1,-21.4A2.6 1.3 0 0 1 12.3,-21.4L12.3,-15.2A2.6 1.3 0 0 1 7.1,-15.2Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="9.7"
        cy="-21.4"
        rx="2.6"
        ry="1.3"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="9.7"
        cy="-34"
        rx="3.3"
        ry="1.6"
        fill="none"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M14.4,-30A3.3 1.6 0 0 1 21,-30L21,-11.2A3.3 1.6 0 0 1 14.4,-11.2Z"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <g className="okonly">
        <clipPath id={`${id}-tt-fill-c`}>
          <path d="M15.1,-30.2L15.3,-30.6L15.8,-30.9L16.5,-31.1L17.3,-31.3L18.1,-31.3L18.9,-31.1L19.5,-30.9L20,-30.6L20.3,-30.2L20.3,-11L20,-10.6L19.5,-10.3L18.9,-10.1L18.1,-9.9L17.3,-9.9L16.5,-10.1L15.8,-10.3L15.3,-10.6L15.1,-11Z" />
        </clipPath>
        <g clipPath={`url(#${id}-tt-fill-c)`}>
          <g className="fx fx-tt-fill">
            <g className="acc">
              <path
                d="M15.1,-11.2A2.6 1.3 0 0 1 20.3,-11.2L20.3,6.3A2.6 1.3 0 0 1 15.1,6.3Z"
                fill="var(--face)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <ellipse
                cx="17.7"
                cy="-11.2"
                rx="2.6"
                ry="1.3"
                fill="var(--face)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            </g>
          </g>
        </g>
      </g>
      <g className="fail">
        <clipPath id={`${id}-tt-over-c`}>
          <path d="M15.1,-30.2L15.3,-30.6L15.8,-30.9L16.5,-31.1L17.3,-31.3L18.1,-31.3L18.9,-31.1L19.5,-30.9L20,-30.6L20.3,-30.2L20.3,-11L20,-10.6L19.5,-10.3L18.9,-10.1L18.1,-9.9L17.3,-9.9L16.5,-10.1L15.8,-10.3L15.3,-10.6L15.1,-11Z" />
        </clipPath>
        <g clipPath={`url(#${id}-tt-over-c)`}>
          <g className="fx fx-tt-over">
            <g className="acc">
              <path
                d="M15.1,-11.2A2.6 1.3 0 0 1 20.3,-11.2L20.3,6.3A2.6 1.3 0 0 1 15.1,6.3Z"
                fill="var(--face)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <ellipse
                cx="17.7"
                cy="-11.2"
                rx="2.6"
                ry="1.3"
                fill="var(--face)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            </g>
          </g>
        </g>
      </g>
      <ellipse
        cx="17.7"
        cy="-30"
        rx="3.3"
        ry="1.6"
        fill="none"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M22.3,-26A3.3 1.6 0 0 1 28.9,-26L28.9,-7.2A3.3 1.6 0 0 1 22.3,-7.2Z"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M23,-19.7A2.6 1.3 0 0 1 28.2,-19.7L28.2,-7.2A2.6 1.3 0 0 1 23,-7.2Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="25.6"
        cy="-19.7"
        rx="2.6"
        ry="1.3"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="25.6"
        cy="-26"
        rx="3.3"
        ry="1.6"
        fill="none"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <g className="okonly">
        <g className="fx fx-tt-pip">
          <path
            d="M16.8,-47.5A0.9 0.4 0 0 1 18.6,-47.5L18.6,-35A0.9 0.4 0 0 1 16.8,-35Z"
            fill="var(--face)"
            stroke="var(--line)"
            strokeWidth="1"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
          <ellipse
            cx="17.7"
            cy="-47.5"
            rx="0.9"
            ry="0.4"
            fill="var(--face)"
            stroke="var(--line)"
            strokeWidth="1"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
          <path
            d="M15.4,-53.7A2.3 1.1 0 0 1 20,-53.7L20,-46.2A2.3 1.1 0 0 1 15.4,-46.2Z"
            fill="var(--face)"
            stroke="var(--line)"
            strokeWidth="1"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
          <ellipse
            cx="17.7"
            cy="-53.7"
            rx="2.3"
            ry="1.1"
            fill="var(--face)"
            stroke="var(--line)"
            strokeWidth="1"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
          <path
            d="M15.4,-53.7C16.4,-56.5 16.8,-57.5 17.7,-57.5C18.5,-57.5 18.9,-56.5 19.9,-53.7A2.3 1.1 0 0 1 15.4,-53.7Z"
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
        <g className="fx fx-tt-pip2">
          <path
            d="M16.8,-47.5A0.9 0.4 0 0 1 18.6,-47.5L18.6,-35A0.9 0.4 0 0 1 16.8,-35Z"
            fill="var(--face)"
            stroke="var(--line)"
            strokeWidth="1"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
          <ellipse
            cx="17.7"
            cy="-47.5"
            rx="0.9"
            ry="0.4"
            fill="var(--face)"
            stroke="var(--line)"
            strokeWidth="1"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
          <path
            d="M15.4,-53.7A2.3 1.1 0 0 1 20,-53.7L20,-46.2A2.3 1.1 0 0 1 15.4,-46.2Z"
            fill="var(--face)"
            stroke="var(--line)"
            strokeWidth="1"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
          <ellipse
            cx="17.7"
            cy="-53.7"
            rx="2.3"
            ry="1.1"
            fill="var(--face)"
            stroke="var(--line)"
            strokeWidth="1"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
          <path
            d="M15.4,-53.7C16.4,-56.5 16.8,-57.5 17.7,-57.5C18.5,-57.5 18.9,-56.5 19.9,-53.7A2.3 1.1 0 0 1 15.4,-53.7Z"
            fill="var(--face)"
            stroke="var(--line)"
            strokeWidth="1"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
        </g>
      </g>
      <g className="okonly">
        <g className="fx fx-tt-drop0">
          <g className="acc">
            <circle cx="17.7" cy="-31.2" r="0.9" fill="var(--line)" />
          </g>
        </g>
        <g className="fx fx-tt-drop1">
          <g className="acc">
            <circle cx="17.7" cy="-31.2" r="0.9" fill="var(--line)" />
          </g>
        </g>
        <g className="fx fx-tt-drop2">
          <g className="acc">
            <circle cx="17.7" cy="-31.2" r="0.9" fill="var(--line)" />
          </g>
        </g>
      </g>
      <g className="fail">
        <g className="fx fx-tt-hit">
          <g className="acc">
            <path
              d="M21.1,-30.6L24.5,-30M19.9,-28.9L23.6,-24.9M17.6,-28.2L17.5,-25.3M15.4,-29L11.4,-25.2M14.2,-30.8L10.8,-30.3M14.7,-32.8L9.6,-35.4M16.6,-34.1L15.5,-36.9M19,-34L21.2,-38.7M20.8,-32.7L23.8,-34.1"
              fill="none"
              stroke="var(--line)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          </g>
        </g>
        <g className="fx fx-tt-spill">
          <g className="acc">
            <circle cx="15.4" cy="-28.8" r="1.1" fill="var(--line)" />
          </g>
        </g>
      </g>
      <path
        d="M29.2,-0.6Q29.2,-2.8 31.1,-3.8L32.5,-4.5Q34.5,-5.5 35.7,-4.9L35.9,-4.8Q37.1,-4.1 37.1,-1.9L37.1,19.9Q37.1,22.1 35.2,23.1L33.8,23.8Q31.8,24.8 30.6,24.1L30.4,24Q29.2,23.4 29.2,21.2Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M35.4,-3.3L33.6,-2.4Q31.8,-1.5 30.1,-2.4L30.9,-1.9"
        fill="none"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
    </>
  );
}
