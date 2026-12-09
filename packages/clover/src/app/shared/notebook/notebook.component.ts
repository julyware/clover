import { Component, computed, input, model, OnInit, output, Signal } from "@angular/core";
import { AstTreeNode, EditorReveal } from "../model";
import { ApiNoteBookComponent } from "./openapi/api-notebook.component";
import { EditorComponent } from "./editor/editor.component";


@Component({
    selector: '[notebook]',
    templateUrl: './notebook.component.html',
    styleUrls: ['./notebook.component.css'],
    standalone: true,
    imports: [EditorComponent, ApiNoteBookComponent]
})
export class NoteBookComponent implements OnInit {

    data = model<AstTreeNode>()
    readonly reveal = input<EditorReveal | null>(null);
    readonly saved = output();
    readonly contentChanged = output<void>();

    fileType: Signal<string> = computed(()=> {
        const data = this.data()
        if(data) {
            const fileName = data.label;
            if(fileName.endsWith(".json")) {
                return 'text'
            } else if (fileName.endsWith("ospec")) {
                return 'ospec'
            } else {
                return 'text'
            }
        }
        return 'text'
    })


    ngOnInit(): void {
    }

    saveText(evt: any) {
        this.saved.emit(evt)
    }
}

