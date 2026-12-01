// tabs.ts — the .folder-tabs widget's behavior (styled by tabs.css).

declare global {
    interface Window {
        openTab: (evt: Event, tab: string) => void;
    }
}

function openTab(evt: Event, tab: string): void {
    const tabcontent = document.getElementsByClassName("content__inner") as HTMLCollectionOf<HTMLElement>;
    for (let i = 0; i < tabcontent.length; i++) {
        tabcontent[i].style.display = "none";
    }

    const tablinks = document.getElementsByClassName("tab");
    for (let i = 0; i < tablinks.length; i++) {
        tablinks[i].className = tablinks[i].className.replace(" active", "");
    }

    const panel = document.getElementById(tab);
    if (panel) panel.style.display = "block";
    (evt.currentTarget as HTMLElement).className += " active";
}
// Expose globally so inline onclick="openTab(...)" handlers still work when this
// file is loaded as a module (module top-level functions aren't global).
window.openTab = openTab;

//Horizontal scroll for the tabs on mousewheel. If tabs are longer than the content section, there's a scroll bar but it's hidden to retain the design.
const scrollContainer = document.querySelector<HTMLElement>(".tabs");
if (window.innerWidth > 800 && scrollContainer) {
    scrollContainer.addEventListener("wheel", (evt) => {
        evt.preventDefault();
        scrollContainer.scrollLeft += evt.deltaY;
    });
}

export {};
